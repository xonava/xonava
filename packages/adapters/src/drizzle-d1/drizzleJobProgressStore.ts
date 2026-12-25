import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { D1_HOLD_TABLES, notHeld } from "../drizzle-shared/holdGuard"
import { ConfigurationError, ConflictError, FencedOutError } from "@xonava/core/domain"
import { decodeStoredJobCheckpoint, validateJobProgress, validateJobProgressPrune, type JobProgress, type JobProgressFence, type JobProgressPort, type JobProgressPruneRequest, type JobProgressRetentionPort, type JobPruneResult } from "@xonava/core/execution"
import { coveringFence } from "../drizzle-shared/fencing"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import type { D1AtomicDatabase } from "./d1AtomicRecordBackend"

interface StoredRow { job_id: string; attempt: number; sequence: number; percent: number | null; checkpoint: string | null; updated_at_ms: number }

/** Physical jobs-table columns that fence progress writes on the live claim of the job. */
export interface D1JobProgressFenceColumns {
  id: string
  status: string
  workerId: string
  claimToken: string
  attempt: string
  leaseExpiresAt: string
}

/** The shipped jobs table's columns (`migrations/d1/0010_remaining_framework_tables.sql`). */
const DEFAULT_FENCE_COLUMNS: D1JobProgressFenceColumns = { id: "id", status: "status", workerId: "lease_owner", claimToken: "claim_token", attempt: "attempts", leaseExpiresAt: "lease_expires_at" }

export interface DrizzleD1JobProgressStoreOptions {
  /** The jobs table whose live claim fences progress writes (default `jobs`, the shipped table). */
  readonly jobsTable?: string
  /** The progress table (default `job_progress`, created by migration `0011`). */
  readonly progressTable?: string
  /** The job store's `columnMap.jobs`: the fence then uses its own `id`, `status`, `leaseOwner`, `claimToken`, `attempts` and `leaseExpiresAt` columns. */
  readonly jobColumns?: DrizzleColumnMap
  /** Explicit physical fence column names (override `jobColumns`). */
  readonly fenceColumns?: Partial<D1JobProgressFenceColumns>
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
function identifier(name: unknown, label: string): string {
  if (typeof name !== "string" || !IDENTIFIER.test(name)) throw new ConfigurationError(`Unsafe or missing D1 identifier for job progress '${label}': it is interpolated into SQL, so it must be a plain identifier. Fix: configure '${label}' with a column name of letters, digits and underscores (at most 63 characters, not starting with a digit).`)
  return `"${name}"`
}
const columnName = (columns: DrizzleColumnMap, key: string): string | undefined => (columns[key] as unknown as { name?: string } | undefined)?.name
const NOW_MS = "CAST(unixepoch('subsec')*1000 AS INTEGER)"

function toProgress(row: StoredRow): JobProgress {
  return { jobId: row.job_id, attempt: row.attempt, sequence: row.sequence, ...(row.percent === null ? {} : { percent: row.percent }), ...(row.checkpoint === null ? {} : { checkpoint: decodeStoredJobCheckpoint(row.checkpoint) }), updatedAt: new Date(row.updated_at_ms).toISOString() }
}

/**
 * Job progress on D1. A write is fenced on the live claim of a row of the real jobs table: the job must be `running`, held by the
 * writer's worker and claim token at the writer's attempt, with an unexpired lease (D1 clock). Progress rows are not tied to the job by
 * a foreign key (a job store prune can delete the job first), so `prune` deletes the rows whose job is gone or no longer runnable.
 */
export class DrizzleD1JobProgressStore implements JobProgressPort, JobProgressRetentionPort {
  private readonly jobs: string
  private readonly progress: string
  private readonly tenantColumn: string | undefined
  private readonly fence: Record<keyof D1JobProgressFenceColumns, string>
  constructor(private readonly database: D1AtomicDatabase, options: DrizzleD1JobProgressStoreOptions = {}) {
    this.jobs = identifier(options.jobsTable ?? "jobs", "jobsTable")
    this.progress = identifier(options.progressTable ?? "job_progress", "progressTable")
    const fromJobStore: Partial<D1JobProgressFenceColumns> = options.jobColumns ? {
      id: columnName(options.jobColumns, "id"), status: columnName(options.jobColumns, "status"), workerId: columnName(options.jobColumns, "leaseOwner"),
      claimToken: columnName(options.jobColumns, "claimToken"), attempt: columnName(options.jobColumns, "attempts"), leaseExpiresAt: columnName(options.jobColumns, "leaseExpiresAt"),
    } as Partial<D1JobProgressFenceColumns> : {}
    // A column the job store's map does not declare keeps the shipped name instead of becoming undefined.
    const defined = (columns: Partial<D1JobProgressFenceColumns>) => Object.fromEntries(Object.entries(columns).filter(([, value]) => value !== undefined))
    const merged = { ...DEFAULT_FENCE_COLUMNS, ...defined(fromJobStore), ...defined(options.fenceColumns ?? {}) }
    const tenant = options.jobColumns ? (options.jobColumns as Record<string, { name?: string } | undefined>).tenantId?.name : options.fenceColumns === undefined && options.jobsTable === undefined ? "tenant_id" : undefined
    this.tenantColumn = tenant === undefined ? undefined : identifier(tenant, "tenantId" as never)
    this.fence = {
      id: identifier(merged.id, "id"), status: identifier(merged.status, "status"), workerId: identifier(merged.workerId, "workerId"),
      claimToken: identifier(merged.claimToken, "claimToken"), attempt: identifier(merged.attempt, "attempt"), leaseExpiresAt: identifier(merged.leaseExpiresAt, "leaseExpiresAt"),
    }
  }

  private fenceWhere(): string {
    const f = this.fence
    return `${f.id}=? AND ${f.status}='running' AND ${f.workerId}=? AND ${f.claimToken}=? AND ${f.attempt}=? AND ${f.leaseExpiresAt}>${NOW_MS}`
  }

  async read(jobId: string): Promise<JobProgress | null> {
    const row = await this.database.prepare(`SELECT job_id,attempt,sequence,percent,checkpoint,updated_at_ms FROM ${this.progress} WHERE job_id=?`).bind(jobId).first<StoredRow>()
    return row ? toProgress(row) : null
  }

  async write(fence: JobProgressFence, expectedSequence: number, progress: { percent?: number; checkpoint?: Record<string, unknown> }): Promise<JobProgress> {
    validateJobProgress(progress)
    const claim = coveringFence(fence.fence, "job", fence.jobId)
    if (!claim) throw new FencedOutError("Job progress ownership was lost")
    const p = this.progress
    const row = await this.database.prepare(`INSERT INTO ${p}(job_id,attempt,sequence,percent,checkpoint,updated_at_ms) SELECT ${this.fence.id},${this.fence.attempt},?,?,?,${NOW_MS} FROM ${this.jobs} WHERE ${this.fenceWhere()} AND (?=0 OR EXISTS(SELECT 1 FROM ${p} WHERE job_id=?)) ON CONFLICT(job_id) DO UPDATE SET attempt=excluded.attempt,sequence=excluded.sequence,percent=excluded.percent,checkpoint=excluded.checkpoint,updated_at_ms=excluded.updated_at_ms WHERE ${p}.sequence=? RETURNING job_id,attempt,sequence,percent,checkpoint,updated_at_ms`)
      .bind(expectedSequence + 1, progress.percent ?? null, progress.checkpoint === undefined ? null : JSON.stringify(progress.checkpoint), fence.jobId, claim.owner, claim.token, fence.attempt, expectedSequence, fence.jobId, expectedSequence).first<StoredRow>()
    if (!row) {
      const owner = await this.database.prepare(`SELECT 1 AS ok FROM ${this.jobs} WHERE ${this.fenceWhere()}`).bind(fence.jobId, claim.owner, claim.token, fence.attempt).first()
      if (!owner) throw new FencedOutError("Job progress ownership was lost", claim.resource)
      throw new ConflictError("Job progress sequence conflict")
    }
    return toProgress(row)
  }

  /**
   * Deletes up to `limit` progress rows whose job no longer exists or is not `pending`, `retrying` or `running`: progress only resumes a
   * runnable job. One atomic statement; D1 serializes writes, so it cannot race a claim into deleting a live job's progress.
   */
  async prune(request?: JobProgressPruneRequest): Promise<JobPruneResult> {
    const { limit } = validateJobProgressPrune(request)
    const result = await this.database.prepare(`DELETE FROM ${this.progress} WHERE job_id IN (SELECT p.job_id FROM ${this.progress} p WHERE NOT EXISTS (SELECT 1 FROM ${this.jobs} j WHERE j.${this.fence.id}=p.job_id AND j.${this.fence.status} IN ('pending','retrying','running')) AND ${notHeld(D1_HOLD_TABLES, this.tenantColumn === undefined ? "any" : { tenant: `(SELECT hj.${this.tenantColumn} FROM ${this.jobs} hj WHERE hj.${this.fence.id}=p.job_id)` })} LIMIT ?)`).bind(limit).run()
    return { deleted: result.meta?.changes ?? 0 }
  }

  static { explainMissingDomain(this.prototype, "d1") }
}
