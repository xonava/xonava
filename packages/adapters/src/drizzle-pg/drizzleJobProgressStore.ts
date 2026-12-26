import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, pgHoldTables, type HeldBy } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { pgSchemaName } from "./pgSchemaName"
import type { Pool } from "pg"
import { ConfigurationError, ConflictError, FencedOutError } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import { decodeStoredJobCheckpoint, validateJobProgress, validateJobProgressPrune, type JobProgress, type JobProgressFence, type JobProgressPort, type JobProgressPruneRequest, type JobProgressRetentionPort, type JobPruneResult } from "@xonava/core/execution"

/** Physical jobs-table columns that fence progress writes on the live claim. */
export interface JobProgressFenceColumns {
  id: string
  workerId: string
  claimToken: string
  attempt: string
  leaseExpiresAt: string
}

/** Defaults kept for the standalone progress schema (`worker_id`, `attempt`). */
const DEFAULT_FENCE_COLUMNS: JobProgressFenceColumns = { id: "id", workerId: "worker_id", claimToken: "claim_token", attempt: "attempt", leaseExpiresAt: "lease_expires_at" }

function quotedColumn(name: unknown, label: string): string {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) throw new ConfigurationError(`Unsafe or missing PostgreSQL column name for job progress '${label}': it is interpolated into SQL, so it must be a plain identifier. Fix: configure '${label}' with a column name of letters, digits and underscores (at most 63 characters, not starting with a digit).`)
  return `"${name}"`
}

function columnName(columns: DrizzleColumnMap, key: string): string | undefined {
  return (columns[key] as unknown as { name?: string } | undefined)?.name
}

export class DrizzlePgJobProgressStore implements JobProgressPort, JobProgressRetentionPort {
  private readonly schema: string
  private readonly jobsTable: string
  private readonly tenantColumn: string | undefined
  private readonly fence: Record<keyof JobProgressFenceColumns, string>
  private readonly status: string
  /**
   * @param options.schema PostgreSQL schema holding `job_progress` and the jobs table (default `public`).
   * @param options.jobsTable jobs table whose live claim fences progress writes (default `jobs`).
   * @param options.jobColumns the DrizzleJobStore's `columnMap.jobs`; the fence then uses the job
   *   store's own `id`, `leaseOwner`, `claimToken`, `attempts` and `leaseExpiresAt` columns.
   * @param options.fenceColumns explicit physical fence column names (overrides `jobColumns`).
   * @param options.statusColumn the jobs table's status column, used by `prune` (default from `jobColumns`, else `status`).
   * Without either, the default `worker_id`/`attempt` column names are used.
   */
  constructor(private readonly pool: Pick<Pool, "query">, options: { schema?: string; jobsTable?: string; jobColumns?: DrizzleColumnMap; fenceColumns?: Partial<JobProgressFenceColumns>; statusColumn?: string } = {}) {
    this.schema = pgSchemaName(options.schema ?? "public")
    this.jobsTable = pgSchemaName(options.jobsTable ?? "jobs")
    const fromJobStore: Partial<JobProgressFenceColumns> = options.jobColumns ? {
      id: columnName(options.jobColumns, "id"), workerId: columnName(options.jobColumns, "leaseOwner"), claimToken: columnName(options.jobColumns, "claimToken"),
      attempt: columnName(options.jobColumns, "attempts"), leaseExpiresAt: columnName(options.jobColumns, "leaseExpiresAt"),
    } as Partial<JobProgressFenceColumns> : {}
    const merged = { ...DEFAULT_FENCE_COLUMNS, ...(options.jobColumns ? fromJobStore : {}), ...(options.fenceColumns ?? {}) }
    const tenant = options.jobColumns ? (options.jobColumns as Record<string, { name?: string } | undefined>).tenantId?.name : options.fenceColumns === undefined && options.jobsTable === undefined ? "tenant_id" : undefined
    this.tenantColumn = tenant === undefined ? undefined : quotedColumn(tenant, "tenantId" as never)
    this.fence = {
      id: quotedColumn(merged.id, "id"), workerId: quotedColumn(merged.workerId, "workerId"), claimToken: quotedColumn(merged.claimToken, "claimToken"),
      attempt: quotedColumn(merged.attempt, "attempt"), leaseExpiresAt: quotedColumn(merged.leaseExpiresAt, "leaseExpiresAt"),
    }
    this.status = quotedColumn(options.statusColumn ?? (options.jobColumns ? columnName(options.jobColumns, "status") : undefined) ?? "status", "status")
  }

  /** A progress row belongs to its job's tenant; without a tenant column, or without the job, any hold keeps it. */
  private heldBy(alias: string): HeldBy {
    return this.tenantColumn === undefined ? "any" : { tenant: `(SELECT hj.${this.tenantColumn} FROM ${this.schema}.${this.jobsTable} hj WHERE hj.${this.fence.id} = ${alias}.job_id)` }
  }

  /** The progress rows a prune selects: those whose job is gone or no longer pending, retrying or running. The prune and its dry-run count both use it. */
  private idleProgress(alias: string): string {
    return `NOT EXISTS (SELECT 1 FROM ${this.schema}.${this.jobsTable} j WHERE j.${this.fence.id} = ${alias}.job_id AND j.${this.status} IN ('pending', 'retrying', 'running'))`
  }

  /** Dry run: how many progress rows `prune` would select now, at most `cap`; reads only, takes no lock. */
  async countPrunable(request: JobProgressPruneRequest & PruneCountRequest): Promise<PruneCount> {
    validateJobProgressPrune(request)
    const result = await this.pool.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${this.schema}.job_progress q WHERE ${this.idleProgress("q")} AND ${notHeld(pgHoldTables(this.schema), this.heldBy("q"))} LIMIT $1) AS selected`, [request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }

  /**
   * Deletes up to `limit` progress rows whose job no longer exists or has reached a terminal status: progress only
   * resumes a pending, retrying or running job. Rows are locked with SKIP LOCKED and the condition is re-checked.
   */
  async prune(request?: JobProgressPruneRequest): Promise<JobPruneResult> {
    const { limit } = validateJobProgressPrune(request)
    const idle = (alias: string) => `${this.idleProgress(alias)} AND ${notHeld(pgHoldTables(this.schema), this.heldBy(alias))}`
    const result = await this.pool.query(`DELETE FROM ${this.schema}.job_progress p WHERE p.job_id = ANY(ARRAY(SELECT q.job_id FROM ${this.schema}.job_progress q WHERE ${idle("q")} LIMIT $1 FOR UPDATE SKIP LOCKED)) AND ${idle("p")}`, [limit])
    return { deleted: result.rowCount ?? 0 }
  }
  private fenceWhere(): string {
    const fence = this.fence
    return `${fence.id}=$1 AND ${fence.workerId}=$2 AND ${fence.claimToken}=$3 AND ${fence.attempt}=$4 AND ${fence.leaseExpiresAt} > clock_timestamp()`
  }
  async read(jobId: string): Promise<JobProgress | null> {
    const row = (await this.pool.query(`SELECT job_id,attempt,sequence,percent,checkpoint,updated_at FROM ${this.schema}.job_progress WHERE job_id=$1`, [jobId])).rows[0]
    return row ? { jobId: row.job_id, attempt: row.attempt, sequence: Number(row.sequence), ...(row.percent === null ? {} : { percent: Number(row.percent) }), ...(row.checkpoint === null ? {} : { checkpoint: decodeStoredJobCheckpoint(row.checkpoint) }), updatedAt: new Date(row.updated_at).toISOString() } : null
  }
  async write(fence: JobProgressFence, expectedSequence: number, progress: { percent?: number; checkpoint?: Record<string, unknown> }): Promise<JobProgress> {
    validateJobProgress(progress)
    const claim = coveringFence(fence.fence, "job", fence.jobId)
    if (!claim) throw new FencedOutError("Job progress ownership was lost")
    const result = await this.pool.query(`INSERT INTO ${this.schema}.job_progress(job_id,attempt,sequence,percent,checkpoint,updated_at) SELECT ${this.fence.id},${this.fence.attempt},$5,$6,$7::jsonb,clock_timestamp() FROM ${this.schema}.${this.jobsTable} WHERE ${this.fenceWhere()} AND ($8::bigint=0 OR EXISTS(SELECT 1 FROM ${this.schema}.job_progress WHERE job_id=$1)) ON CONFLICT(job_id) DO UPDATE SET attempt=EXCLUDED.attempt,sequence=EXCLUDED.sequence,percent=EXCLUDED.percent,checkpoint=EXCLUDED.checkpoint,updated_at=EXCLUDED.updated_at WHERE ${this.schema}.job_progress.sequence=$8 RETURNING job_id,attempt,sequence,percent,checkpoint,updated_at`, [fence.jobId, claim.owner, claim.token, fence.attempt, expectedSequence + 1, progress.percent ?? null, progress.checkpoint === undefined ? null : JSON.stringify(progress.checkpoint), expectedSequence])
    const row = result.rows[0]
    if (!row) {
      const owner = (await this.pool.query(`SELECT 1 FROM ${this.schema}.${this.jobsTable} WHERE ${this.fenceWhere()}`, [fence.jobId, claim.owner, claim.token, fence.attempt])).rowCount
      if (!owner) throw new FencedOutError("Job progress ownership was lost", claim.resource)
      throw new ConflictError("Job progress sequence conflict")
    }
    return { jobId: row.job_id, attempt: row.attempt, sequence: Number(row.sequence), ...(row.percent === null ? {} : { percent: Number(row.percent) }), ...(row.checkpoint === null ? {} : { checkpoint: row.checkpoint }), updatedAt: new Date(row.updated_at).toISOString() }
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}
