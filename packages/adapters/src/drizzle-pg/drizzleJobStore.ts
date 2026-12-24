import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext, encodeStoredTraceContext } from "@xonava/core/telemetry"
import { notHeld, pgHoldTables, tenantNotHeld } from "../drizzle-shared/holdGuard"
import { getTableConfig } from "drizzle-orm/pg-core"
import { withSchemaGuard, type SchemaGuard } from "@xonava/core/bootstrap"
import { resolveIntegerSetting } from "../drizzle-shared/integerSetting"
import { and, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lte, lt, ne, or, sql, asc, type AnyColumn, type SQL } from "drizzle-orm"
import { ConfigurationError, ConflictError, FENCED_OUT, createFencingToken, fencingResource } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import type {
  JobStore,
  ClaimDueJobsArgs,
  RenewLeaseArgs,
  CompleteJobArgs,
  RetryJobArgs,
  FailJobArgs, ReleaseJobArgs, StartJobArgs, JobStartResult, JobStoreCapabilities,
  CancelJobArgs,
  GetJobByIdArgs,
  GetByCorrelationIdArgs,
  GetLatestPriorScheduleExecutionArgs,
  GetByIdempotencyKeyArgs,
  FindPendingArgs,
  EnqueueJobArgs,
  StoredJob,
  JobTransitionResult,
} from "@xonava/core/execution"
import { claimFairly, fairClaim, FairClaimCursors, validateJobClaimFairness, type FairClaimDriver, type FairGroup } from "@xonava/core/execution"
import { groupPriorities, openJobs, tenantPairs } from "../drizzle-shared/fairWalk"
import { REQUEUEABLE_JOB_STATUSES, validateJobList, type JobAdminPort, type JobPage, type ListJobsArgs, type RequeueJobArgs } from "@xonava/core/execution"
import { pageFromRows } from "@xonava/core/domain"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { TERMINAL_JOB_STATUSES, validateJobPrune, type JobPruneRequest, type JobPruneResult, type JobRetentionPort } from "@xonava/core/execution"
import { assertRequesterCanEnqueueScope, assertJobScopeCanEnqueue, assertDurableJob, assertDurableIdentifier, requesterJobScope, requesterTenantId, scheduleCorrelationId, CorruptJobMetadataError, JobIdempotencyConflictError } from "@xonava/core/execution"
import { buildJobFingerprintInput, decodeStoredJobMaxAttempts, encodeStoredJobMaxAttempts, fingerprintJob, jobFingerprintMatches } from "@xonava/core/execution"
import { AUTHORITY_GAP_PROBE_LIMIT, assertAuthorityColumn, readStoredAuthority } from "../drizzle-shared/executionAuthority"
import { encodeEnqueueAuthority } from "@xonava/core/execution"
import { decodePersistedJobFingerprint, decodePersistedJobScope, encodeJobScope, jobIdempotencyScope, readPersistedScopeKey, requesterIdempotencyScope } from "../drizzle-shared/jobScope"
import { uuidv7 } from "uuidv7"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { getAffectedRows } from "./pgUtils"
import { normalizeDrizzleError, rethrowNormalizedDrizzleError } from "../drizzle-shared/errors"

export interface DrizzleJobStoreConfig {
  jobsTable: AnyPgTable
  executionsTable: AnyPgTable
  executionHistory?: "best_effort" | "required"
  /** Final-attempt jobs whose lease expired that one claim moves to dead_letter (default 100, 1 to 1000). A larger sweep clears a backlog faster and holds the claim longer. */
  deadLetterSweepLimit?: number
  columnMap: {
    jobs: DrizzleColumnMap
    executions: DrizzleColumnMap
  }
  /**
   * A schema guard (for example `createPgSchemaGuard(...)`). Every method awaits it before it runs, so the first operation checks the
   * schema and a failed check fails closed until the schema is fixed; a passed check adds no query. Without it the store never checks.
   */
  schemaGuard?: SchemaGuard
}

function parseMetadata(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== "string") throw new CorruptJobMetadataError("Job metadata must be a JSON object")
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("metadata must be a JSON object")
    return parsed as Record<string, unknown>
  } catch (error) { throw new CorruptJobMetadataError("Job metadata is not valid JSON", { cause: error }) }
}

/**
 * PostgreSQL text cannot hold U+0000 (the write fails with 22021), so a failure message that contains one would make
 * the transition throw and leave the job to be reclaimed after its lease. Replace it with U+FFFD like an invalid byte.
 */
function pgText(value: string): string {
  return value.includes("\u0000") ? value.replaceAll("\u0000", "\uFFFD") : value
}

/** The order a claim hands its jobs back in: the claim order of the queue. */
function byClaimOrder(left: StoredJob, right: StoredJob): number {
  return left.priority - right.priority || left.runAt.getTime() - right.runAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

/** Most exhausted expired leases dead-lettered by one claimDue call; the rest wait for the next call. */
const DEFAULT_DEAD_LETTER_SWEEP_LIMIT = 100

/** Stable, sanitized reason recorded when a final attempt's lease expires. */
export const LEASE_EXPIRED_ON_FINAL_ATTEMPT = "Lease expired on final attempt"

/** Reports a history failure by framework error code only; provider messages and SQL never escape. */
function historyFailure(error: unknown): JobTransitionResult {
  return { applied: false, reason: "HISTORY_FAILED", historyError: `Execution history persistence failed (${normalizeDrizzleError(error, "postgresql").code})` }
}

/**
 * Drizzle's insert `.values()` is keyed by the table's TypeScript property
 * names, not physical column names. Resolve the property that owns `column`.
 */
function propertyKeyFor(table: AnyPgTable, column: AnyColumn, label: string): string {
  const columns = getTableColumns(table) as Record<string, AnyColumn>
  for (const [key, candidate] of Object.entries(columns)) if (candidate === column) return key
  for (const [key, candidate] of Object.entries(columns)) if (candidate.name === column.name) return key
  throw new ConfigurationError(`Job store '${label}' column does not belong to the executions table. Fix: map '${label}' to a column of the executions table.`)
}

function readJobScope(row: Record<string, unknown>): StoredJob["scope"] {
  const scope = row.scope
  if (scope !== "tenant" && scope !== "platform" && scope !== "system") {
    throw new ConfigurationError(`Job ${String(row.id)} has a missing or invalid scope, so it is never run. Fix: repair the scope columns of the row, or delete the job.`)
  }
  return scope
}

function toStoredJob(row: Record<string, unknown>): StoredJob {
  const scope = readJobScope(row)
  const tenantId = (row.tenantId as string) ?? null
  // A running row without startedAt is a reservation: claimDue leaves startedAt empty and `start` stamps it.
  const reserved = row.status === "running" && !row.startedAt
  return {
    id: row.id as string,
    jobType: row.jobType as string,
    jobVersion: row.jobVersion as number,
    tenantId,
    scope,
    executionScope: decodePersistedJobScope(scope, tenantId, readPersistedScopeKey(row.scopeKey)),
    payload: row.payload as string,
    status: row.status as StoredJob["status"],
    priority: row.priority as number,
    currentAttempt: row.attempts as number,
    attemptsCompleted: reserved ? (row.attempts as number) : Math.max(0, (row.attempts as number) - 1),
    reserved,
    maxAttempts: decodeStoredJobMaxAttempts(row.maxAttempts),
    runAt: new Date(row.runAt as string),
    nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt as string) : null,
     leaseOwner: (row.leaseOwner as string) ?? null,
     leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt as string) : null,
     claimToken: (row.claimToken as string) ?? null,
    fence: row.leaseOwner && row.claimToken ? createFencingToken(fencingResource("job", row.id as string), row.leaseOwner as string, row.claimToken as string) : null,
    idempotencyKey: (row.idempotencyKey as string) ?? null,
    fingerprint: decodePersistedJobFingerprint(row.fingerprint),
    correlationId: (row.correlationId as string) ?? null,
    lastError: (row.lastError as string) ?? null,
    resultPayload: (row.resultPayload as string) ?? null,
    metadata: row.metadata ? parseMetadata(row.metadata) : null,
    partitionKey: (row.partitionKey as string | null) ?? null,
    authority: readStoredAuthority(row.authority),
    ...(row.traceContext == null ? {} : { traceContext: decodeStoredTraceContext(row.traceContext) }),
    createdAt: new Date(row.createdAt as string),
    startedAt: row.startedAt ? new Date(row.startedAt as string) : null,
    completedAt: row.completedAt ? new Date(row.completedAt as string) : null,
  }
}

export class DrizzleJobStore implements JobStore, JobRetentionPort, JobAdminPort {
  private static readonly REQUIRED_JOB_COLUMNS = [
    "id", "jobType", "jobVersion", "tenantId", "scope", "payload", "status", "priority", "attempts",
    "maxAttempts", "runAt", "nextAttemptAt", "leaseOwner", "leaseExpiresAt", "claimToken",
    "idempotencyKey", "idempotencyScope", "fingerprint", "correlationId", "lastError",
    "resultPayload", "metadata", "createdAt", "startedAt", "completedAt", "partitionKey",
  ] as const

  private readonly jobs: DrizzleColumnMap
  private readonly deadLetterSweepLimit: number
  private readonly executions: DrizzleColumnMap

  constructor(private readonly db: DrizzleSessionLike, config: DrizzleJobStoreConfig) {
    this.jobs = config.columnMap.jobs
    this.executions = config.columnMap.executions
    this.jobsTable = config.jobsTable
    this.executionsTable = config.executionsTable
    this.executionHistory = config.executionHistory ?? "best_effort"
    this.deadLetterSweepLimit = resolveIntegerSetting({ name: "deadLetterSweepLimit", value: config.deadLetterSweepLimit, defaultValue: DEFAULT_DEAD_LETTER_SWEEP_LIMIT, min: 1, max: 1000 })
    if (this.executionHistory === "required" && typeof this.db.atomicJobTransition !== "function") {
      throw new ConfigurationError("executionHistory 'required' requires a session that provides atomicJobTransition")
    }
    for (const column of DrizzleJobStore.REQUIRED_JOB_COLUMNS) {
      if (!this.jobs[column]) {
        throw new ConfigurationError(`Job store is missing the required '${column}' column in its column map, so jobs could not be stored. Fix: map '${column}' to a table column (see the reference schema).`)
      }
    }
    this.partitionKeyColumnName = (this.jobs.partitionKey as unknown as { name?: string }).name ?? "partition_key"
    this.leaseExpiresAtColumnName = (this.jobs.leaseExpiresAt as unknown as { name?: string } | undefined)?.name ?? "lease_expires_at"
    this.physicalIdColumn = (this.jobs.id as unknown as { name?: string }).name ?? "id"
    this.physicalStatusColumn = (this.jobs.status as unknown as { name?: string }).name ?? "status"

    // Validate and store required execution-history column objects from the map.
    const REQUIRED_EXEC_COLUMNS = ["id", "jobId", "attempt", "workerId", "status", "errorMessage", "startedAt", "finishedAt"] as const
    for (const col of REQUIRED_EXEC_COLUMNS) {
      if (!this.executions[col]) {
        throw new ConfigurationError(`Job store is missing the required '${col}' column in its executions column map, so job history could not be stored. Fix: map '${col}' to a table column (see the reference schema).`)
      }
    }
    this.execId = this.executions.id!
    this.execJobId = this.executions.jobId!
    this.execAttempt = this.executions.attempt!
    this.execWorkerId = this.executions.workerId!
    this.execStatus = this.executions.status!
    this.execErrorMessage = this.executions.errorMessage!
    this.execStartedAt = this.executions.startedAt!
    this.execFinishedAt = this.executions.finishedAt!
    this.execKeys = Object.fromEntries(REQUIRED_EXEC_COLUMNS.map((col) => [col, propertyKeyFor(this.executionsTable, this.executions[col]!, col)])) as Record<(typeof REQUIRED_EXEC_COLUMNS)[number], string>
  }

  /** Reserve/start is always on; terminal history is atomic exactly when `executionHistory` is "required". */
  get capabilities(): JobStoreCapabilities {
    return { reserveStart: true, atomicTerminalHistory: this.executionHistory === "required", tenantFairness: true }
  }

  /** Where each dispatcher's tenant ring stands (fair claims only). */
  private readonly fairCursors = new FairClaimCursors()
  private readonly jobsTable: AnyPgTable
  private readonly executionsTable: AnyPgTable
  private readonly executionHistory: "best_effort" | "required"
  private readonly partitionKeyColumnName: string
  private readonly leaseExpiresAtColumnName: string
  private readonly physicalIdColumn: string
  private readonly physicalStatusColumn: string

  // Required execution-history column objects derived from the column map.
  // Used as keys in .values() inserts so Drizzle maps them to the correct
  // physical column names even when the column map renames columns.
  private readonly execId: AnyColumn
  private readonly execJobId: AnyColumn
  private readonly execAttempt: AnyColumn
  private readonly execWorkerId: AnyColumn
  private readonly execStatus: AnyColumn
  private readonly execErrorMessage: AnyColumn
  private readonly execStartedAt: AnyColumn
  private readonly execFinishedAt: AnyColumn
  /** TypeScript property keys of the executions table, used as `.values()` keys. */
  private readonly execKeys: Record<"id" | "jobId" | "attempt" | "workerId" | "status" | "errorMessage" | "startedAt" | "finishedAt", string>

  private historyValues(args: { id: string; jobId: string; attempt: number | SQL; workerId: string; status: string; error: string | null | undefined; now: Date }): Record<string, unknown> {
    const keys = this.execKeys
    return {
      [keys.id]: args.id,
      [keys.jobId]: args.jobId,
      [keys.attempt]: args.attempt,
      [keys.workerId]: args.workerId,
      [keys.status]: args.status,
      [keys.errorMessage]: args.error == null ? null : pgText(args.error),
      [keys.startedAt]: args.now,
      [keys.finishedAt]: args.now,
    }
  }

  /** Column of the jobs table qualified by a subquery alias, using its physical name. */
  private aliased(alias: string, column: AnyColumn): SQL {
    return sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`
  }

  /** Same scope, tenant and partition as the outer job row, excluding the row itself. */
  private samePartition(alias: string): SQL {
    const j = this.jobs
    return sql`${this.aliased(alias, j.partitionKey!)} = ${j.partitionKey!} AND ${this.aliased(alias, j.scope!)} = ${j.scope!} AND ${this.aliased(alias, j.tenantId!)} IS NOT DISTINCT FROM ${j.tenantId!}${j.scopeKey ? sql` AND ${this.aliased(alias, j.scopeKey)} IS NOT DISTINCT FROM ${j.scopeKey}` : sql``} AND ${this.aliased(alias, j.id!)} <> ${j.id!}`
  }

  /**
   * The scope-key column value for an insert. The column is optional in the column map so tables created before the
   * scope-key migration keep working for default-key jobs; a non-default platform/system key cannot be stored there,
   * and silently dropping it would run the job under the default key, so that fails instead.
   */
  private scopeKeyValue(scopeKey: string | null): { scopeKey?: string } {
    if (scopeKey === null) return {}
    if (!this.jobs.scopeKey) throw new ConfigurationError("Job store column map has no 'scopeKey' column, so a platform or system job with a non-default key cannot be stored. Fix: apply the scope-key migration and map the column")
    return { scopeKey }
  }

  /** The authority column value for an insert. The column is optional in the column map so unmigrated tables keep working for authority-less jobs; authority is never dropped silently. */
  private authorityValue(authorityJson: string | null): { authority?: string } {
    if (authorityJson === null) return {}
    assertAuthorityColumn(Boolean(this.jobs.authority), "Job store column map")
    return { authority: authorityJson }
  }

  /** The trace column value for an insert. Tracing is observational: a column map without the column stores none. */
  private traceValue(traceJson: string | null): { traceContext?: string } {
    return traceJson === null || !this.jobs.traceContext ? {} : { traceContext: traceJson }
  }

  private tenantFilter(tenantId: string | null) {
     return tenantId === null ? isNull(this.jobs.tenantId!) : eq(this.jobs.tenantId!, tenantId)
  }

  private scopeFilter(scope: string) {
     return eq(this.jobs.scope!, scope)
  }

  private requesterFilters(requester: GetJobByIdArgs["requester"]) {
    const filters = [] as ReturnType<typeof eq>[]
    filters.push(this.scopeFilter(requesterJobScope(requester)))
    const tenantId = requesterTenantId(requester)
    if (tenantId !== null) filters.push(this.tenantFilter(tenantId))
    return filters
  }

  async enqueue(args: EnqueueJobArgs): Promise<StoredJob> {
    const job = args.job
    const { scope, tenantId, scopeKey } = encodeJobScope(job.executionScope)
    const scopeKeyValue = this.scopeKeyValue(scopeKey)
    const runAt = job.runAt ?? new Date()
    assertDurableJob(job, runAt)
    const authorityValue = this.authorityValue(encodeEnqueueAuthority(args.authority, job))
    const traceValue = this.traceValue(encodeStoredTraceContext(job.traceContext, args.authority))
    assertRequesterCanEnqueueScope(args.requester, scope, tenantId)
    assertJobScopeCanEnqueue(scope, tenantId)
    const now = new Date()
    const idempotencyScope = jobIdempotencyScope(job.executionScope)
    const fingerprintInput = buildJobFingerprintInput(job, runAt)
    const fingerprint = await fingerprintJob(fingerprintInput)
    if (job.idempotencyKey) {
      // ON CONFLICT DO NOTHING never raises on a replay, so this is safe inside
      // a caller's transaction (a caught 23505 would abort it with 25P02).
      let inserted: unknown[]
      try {
        inserted = await this.db.insert(this.jobsTable).values({
          id: uuidv7(), jobType: job.jobType, jobVersion: job.jobVersion, tenantId, scope, ...scopeKeyValue, ...authorityValue, ...traceValue,
          payload: JSON.stringify(job.payload), status: "pending", priority: job.priority ?? 0,
          attempts: 0, maxAttempts: encodeStoredJobMaxAttempts(job.maxAttempts), runAt, nextAttemptAt: runAt,
          idempotencyKey: job.idempotencyKey, idempotencyScope, ...(this.jobs.fingerprint ? { fingerprint } : {}), correlationId: job.correlationId ?? null,
          metadata: job.metadata ? JSON.stringify(job.metadata) : null, partitionKey: job.partitionKey ?? null, createdAt: now,
        }).onConflictDoNothing().returning()
      } catch (error) {
        rethrowNormalizedDrizzleError(error, "postgresql")
      }
      if (inserted[0]) return toStoredJob(inserted[0] as Record<string, unknown>)
      const existing = await this.db.select().from(this.jobsTable).where(and(
        eq(this.jobs.idempotencyScope!, idempotencyScope),
        eq(this.jobs.idempotencyKey!, job.idempotencyKey),
      )).limit(1)
      const row = existing[0] as Record<string, unknown> | undefined
      // The insert conflicted on some other unique constraint.
      if (!row) throw new ConflictError("A record with this value already exists", { dialect: "postgresql" })
      const existingFingerprint = row.fingerprint
      if (typeof existingFingerprint !== "string" || existingFingerprint.length === 0) {
        throw new Error("Stored job fingerprint is missing; migrate fingerprints before replaying jobs.")
      }
      if (!(await jobFingerprintMatches(existingFingerprint, fingerprintInput))) throw new JobIdempotencyConflictError(idempotencyScope, job.idempotencyKey)
      return toStoredJob(row)
    }
    const id = uuidv7()
    await this.db.insert(this.jobsTable).values({
      id, jobType: job.jobType, jobVersion: job.jobVersion, tenantId, scope, ...scopeKeyValue, ...authorityValue, ...traceValue,
      payload: JSON.stringify(job.payload), status: "pending", priority: job.priority ?? 0,
      attempts: 0, maxAttempts: encodeStoredJobMaxAttempts(job.maxAttempts), runAt, nextAttemptAt: runAt,
      idempotencyKey: job.idempotencyKey ?? null, idempotencyScope, ...(this.jobs.fingerprint ? { fingerprint } : {}), correlationId: job.correlationId ?? null,
      metadata: job.metadata ? JSON.stringify(job.metadata) : null, partitionKey: job.partitionKey ?? null, createdAt: now,
    })
     const rows = await this.db.select().from(this.jobsTable).where(eq(this.jobs.id!, id)).limit(1)
    if (!rows[0]) throw new Error(`Failed to read back enqueued job ${id}`)
    return toStoredJob(rows[0] as Record<string, unknown>)
  }

  async getById(args: GetJobByIdArgs): Promise<StoredJob | null> {
     const conditions = [eq(this.jobs.id!, args.id)]
    conditions.push(...this.requesterFilters(args.requester))
    const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).limit(1)
    return rows[0] ? toStoredJob(rows[0] as Record<string, unknown>) : null
  }

  async getByCorrelationId(args: GetByCorrelationIdArgs): Promise<StoredJob[]> {
     const conditions = [eq(this.jobs.correlationId!, args.correlationId)]
    conditions.push(...this.requesterFilters(args.requester))
     const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).orderBy(desc(this.jobs.createdAt!)).limit(5).offset(0)
    return rows.map((row: unknown) => toStoredJob(row as Record<string, unknown>))
  }

  async getByIdempotencyKey(args: GetByIdempotencyKeyArgs): Promise<StoredJob | null> {
    const conditions = [eq(this.jobs.idempotencyKey!, args.key), eq(this.jobs.idempotencyScope!, requesterIdempotencyScope(args.requester))]
    conditions.push(...this.requesterFilters(args.requester))
    const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).limit(1)
    return rows[0] ? toStoredJob(rows[0] as Record<string, unknown>) : null
  }

  async getLatestPriorScheduleExecution(args: GetLatestPriorScheduleExecutionArgs): Promise<StoredJob | null> {
    const conditions = [
      eq(this.jobs.correlationId!, scheduleCorrelationId(args.scheduleId)),
      lt(this.jobs.runAt!, args.beforeOccurrence),
    ]
    conditions.push(...this.requesterFilters(args.requester))
    const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).orderBy(desc(this.jobs.runAt!)).limit(1).offset(0)
    return rows[0] ? toStoredJob(rows[0] as Record<string, unknown>) : null
  }

  async claimDue(args: ClaimDueJobsArgs): Promise<StoredJob[]> {
    assertDurableIdentifier(args.workerId, "workerId", 100)
    if (!Number.isSafeInteger(args.limit) || args.limit <= 0) return []
    if (args.fairness !== undefined) return this.claimFairDue(args)
    const j = this.jobs
    const now = args.now ?? new Date()
    const requesterScope = this.requesterFilters(args.requester)
    const scope = requesterScope.length > 0 ? and(...requesterScope) : undefined
    const needAuthority = args.requireAuthority === true
    if (needAuthority) assertAuthorityColumn(Boolean(j.authority), "Job store column map")

    await this.deadLetterExhaustedLeases(scope)

    const { due, noRunningSibling, eligibleIn } = this.claimParts(needAuthority, now, scope)
    const eligible = eligibleIn(undefined)
    // Row locks with SKIP LOCKED let concurrent claimers take disjoint batches.
    // ARRAY(subquery) is an uncorrelated InitPlan, so the locking LIMIT runs
    // exactly once (an IN-subquery may be rescanned and over-claim).
    const candidates = sql`SELECT ${j.id!} FROM ${this.jobsTable} WHERE ${eligible} ORDER BY ${j.priority!} ASC, ${j.runAt!} ASC, ${j.id!} ASC LIMIT ${args.limit} FOR UPDATE SKIP LOCKED`
    const claimed = await this.db.update(this.jobsTable).set(this.reservation(args)).where(and(sql`${j.id!} = ANY(ARRAY(${candidates}))`, due, ...(scope ? [scope] : []), noRunningSibling)).returning<Record<string, unknown>>()
    return claimed.map((row) => toStoredJob(row)).sort(byClaimOrder)
  }

  /** What a claim writes to a job it takes: a reservation, with a fresh token and a lease on the database clock. */
  private reservation(args: ClaimDueJobsArgs) {
    return {
      status: "running", leaseOwner: args.workerId, claimToken: sql`gen_random_uuid()::text`, leaseExpiresAt: sql`now() + (${args.leaseDurationMs} * interval '1 millisecond')`,
      // Reserve only: the attempt counts at `start`, which also stamps startedAt.
      startedAt: null, nextAttemptAt: null,
    }
  }

  /**
   * The conditions of a claim, shared by the plain and the fair claim: what is due, that a job has no running partition sibling, and that it is
   * the head of its partition. `eligibleIn(group)` is all of them with the requester's scope and, for a fair claim, one fairness group.
   */
  private claimParts(needAuthority: boolean, now: Date, scope: SQL | undefined) {
    const j = this.jobs
    const due = and(or(
      and(inArray(j.status!, ["pending", "retrying"]), lt(j.attempts!, j.maxAttempts!), lte(j.nextAttemptAt ?? j.runAt!, now)),
      and(eq(j.status!, "running"), lt(j.attempts!, j.maxAttempts!), lt(j.leaseExpiresAt!, sql`now()`)),
    ), ...(needAuthority ? [isNotNull(j.authority!)] : []))!
    const dueFor = (alias: string) => sql`${needAuthority ? sql`${this.aliased(alias, j.authority!)} IS NOT NULL AND ` : sql``}((${this.aliased(alias, j.status!)} IN ('pending', 'retrying') AND ${this.aliased(alias, j.attempts!)} < ${this.aliased(alias, j.maxAttempts!)} AND ${this.aliased(alias, j.nextAttemptAt ?? j.runAt!)} <= ${now})
      OR (${this.aliased(alias, j.status!)} = 'running' AND ${this.aliased(alias, j.attempts!)} < ${this.aliased(alias, j.maxAttempts!)} AND ${this.aliased(alias, j.leaseExpiresAt!)} < now()))`
    // queue-overlap serialization: at most one job of the same partition
    // (within the same scope and tenant) may be running at a time.
    // A job with no partition key has no siblings (NULL never equals), so both checks are skipped for it instead of probing per row.
    const noRunningSibling = sql`(${j.partitionKey!} IS NULL OR NOT EXISTS (SELECT 1 FROM ${this.jobsTable} sibling WHERE ${this.samePartition("sibling")} AND ${this.aliased("sibling", j.status!)} = 'running' AND ${this.aliased("sibling", j.leaseExpiresAt!)} > now()))`
    // Only the head of each partition is a candidate, so a busy partition can
    // neither fill the LIMIT nor have two of its jobs claimed in one batch.
    const isPartitionHead = sql`(${j.partitionKey!} IS NULL OR NOT EXISTS (SELECT 1 FROM ${this.jobsTable} ahead WHERE ${this.samePartition("ahead")} AND ${dueFor("ahead")}
      AND (${this.aliased("ahead", j.priority!)}, ${this.aliased("ahead", j.runAt!)}, ${this.aliased("ahead", j.id!)}) < (${j.priority!}, ${j.runAt!}, ${j.id!})))`
    const eligibleIn = (group: SQL | undefined) => and(due, ...(scope ? [scope] : []), ...(group ? [group] : []), noRunningSibling, isPartitionHead)
    return { due, noRunningSibling, eligibleIn }
  }

  /**
   * The fair claim (opt-in): the slots are shared across the tenants that have due work (`fairClaim`), each tenant's share claimed by the plain
   * claim's own statement narrowed to that tenant, so order, partition heads, authority and leases are exactly the plain claim's. With
   * `maxRunningPerTenant` the whole claim runs in one transaction that holds a try-lock per tenant (a tenant another dispatcher is serving is
   * skipped), counts the tenant's live running jobs under that lock and never claims past the limit; locks are released at commit.
   */
  private async claimFairDue(args: ClaimDueJobsArgs): Promise<StoredJob[]> {
    const fairness = validateJobClaimFairness(args.fairness, args.requester)
    const j = this.jobs
    const needAuthority = args.requireAuthority === true
    if (needAuthority) assertAuthorityColumn(Boolean(j.authority), "Job store column map")
    const cap = fairness.maxRunningPerTenant
    if (cap !== undefined && (typeof this.db.transaction !== "function" || typeof this.db.execute !== "function")) {
      throw new ConfigurationError("fairness.maxRunningPerTenant needs a session with transaction and execute (createPgSession provides both), because the limit is counted under a lock. Fix: build the job store over createPgSession(db).")
    }
    const scope = this.claimScope(args.requester, fairness.reach)
    await this.deadLetterExhaustedLeases(scope)
    return claimFairly(this.fairCursors, args, (options) => cap === undefined
      ? fairClaim(this.fairDriver(this.db, args, scope, cap), options)
      : this.db.transaction!((db) => fairClaim(this.fairDriver(db, args, scope, cap), options)))
  }

  /** The rows a requester's claim or probe covers: its own scope, or with `reach: "all-tenants"` (a system requester only) system and tenant jobs. */
  private claimScope(requester: ClaimDueJobsArgs["requester"], reach: "all-tenants" | undefined): SQL | undefined {
    return reach === "all-tenants" ? inArray(this.jobs.scope!, ["system", "tenant"]) : and(...this.requesterFilters(requester))
  }

  private fairDriver(db: DrizzleSessionLike, args: ClaimDueJobsArgs, scope: SQL | undefined, cap: number | undefined): FairClaimDriver {
    const j = this.jobs
    const { due, noRunningSibling, eligibleIn } = this.claimParts(args.requireAuthority === true, args.now ?? new Date(), scope)
    /** Slots a tenant may still take under the limit, counted once under its lock and reduced by what this claim takes. */
    const room = new Map<string, number>()
    const now = args.now ?? new Date()
    const table = this.jobsTable
    const columns = { tenantId: j.tenantId!, priority: j.priority!, status: j.status! }
    /** What a fair claim may take: the plain claim's conditions, and nothing before its `run_at`, so that future jobs are never read. */
    const takeable = (group: SQL | undefined) => and(openJobs(columns), eligibleIn(group), lte(j.runAt!, now))
    const only = args.requester.scope === "tenant" ? args.requester.tenantId : undefined
    const driver: FairClaimDriver = {
      dueTenants: async (after, through, count) => {
        // A platform requester has no tenant's jobs.
        if (args.requester.scope === "platform") return []
        const walk = tenantPairs(table, columns, { ...(after === undefined ? {} : { after }), ...(through === undefined ? {} : { through }), ...(only === undefined ? {} : { only }) })
        const found = await db.select({ t: sql<string>`due_walk.t` }).from(walk as never)
          .where(sql`due_walk.p IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} WHERE ${takeable(and(sql`${j.tenantId!} = due_walk.t`, sql`${j.priority!} = due_walk.p`))})`).limit(count) as { t: string }[]
        return found.map((row) => row.t)
      },
      nextPriority: async (group, after) => {
        const walk = groupPriorities(table, columns, this.tenantFilter(group), after)
        const found = await db.select({ p: sql<number>`due_walk.p` }).from(walk as never)
          .where(sql`due_walk.p IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} WHERE ${takeable(and(this.tenantFilter(group), sql`${j.priority!} = due_walk.p`))})`).limit(1) as { p: number | string }[]
        return found[0] === undefined ? undefined : Number(found[0].p)
      },
      claimPriority: async (group, priority, quota) => {
        const candidates = sql`SELECT ${j.id!} FROM ${table} WHERE ${takeable(and(this.tenantFilter(group), eq(j.priority!, priority)))} ORDER BY ${j.priority!} ASC, ${j.runAt!} ASC, ${j.id!} ASC LIMIT ${quota} FOR UPDATE SKIP LOCKED`
        const rows = await db.update(table).set(this.reservation(args)).where(and(sql`${j.id!} = ANY(ARRAY(${candidates}))`, due, ...(scope ? [scope] : []), noRunningSibling)).returning<Record<string, unknown>>()
        if (group !== null && cap !== undefined) room.set(group, (room.get(group) ?? 0) - rows.length)
        return rows.map((row) => toStoredJob(row)).sort(byClaimOrder)
      },
      ...(cap === undefined ? {} : { room: (group: FairGroup) => group === null ? Number.MAX_SAFE_INTEGER : room.get(group) ?? 0 }),
    }
    if (cap === undefined) return driver
    return {
      ...driver,
      prepare: async (groups) => {
        const usable: FairGroup[] = []
        for (const group of groups) {
          if (group === null) { usable.push(group); continue }
          // A try-lock, so two dispatchers never wait for each other (no deadlock); a tenant another dispatcher holds is being served.
          const locked = await db.execute!(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`xonava:job-tenant:${group}`}, 0)) AS locked`)
          if (locked[0]?.locked !== true) continue
          const running = await db.select({ n: sql<string>`count(*)` }).from(this.jobsTable)
            .where(and(eq(j.scope!, "tenant"), eq(j.tenantId!, group), eq(j.status!, "running"), gt(j.leaseExpiresAt!, sql`now()`))).limit(1) as { n: string }[]
          const free = cap - Number(running[0]?.n ?? 0)
          room.set(group, free)
          if (free > 0) usable.push(group)
        }
        return usable
      },
    }
  }

  /**
   * A running job whose lease expired on its final attempt can never be reclaimed; move it to dead_letter (DB clock) so
   * it is not stuck forever, and write its execution-history row with the state change: in "required" mode through the
   * session's atomic transition (one transaction), otherwise as a best-effort insert after the fenced UPDATE. Rows are
   * handled one by one, each fenced on the token it was read with, so a failure leaves only that row for the next call.
   */
  private async deadLetterExhaustedLeases(scope: SQL | undefined): Promise<void> {
    const j = this.jobs
    const expired = and(eq(j.status!, "running"), lt(j.leaseExpiresAt!, sql`now()`), sql`${j.attempts!} >= ${j.maxAttempts!}`, ...(scope ? [scope] : []))
    const rows = await this.db.select().from(this.jobsTable).where(expired).limit(this.deadLetterSweepLimit) as Record<string, unknown>[]
    for (const row of rows) {
      const token = uuidv7()
      const attempt = row.attempts as number
      const workerId = (row.leaseOwner as string | null) ?? "lease-expiry"
      const fence = and(expired, eq(j.id!, row.id as string), row.claimToken == null ? isNull(j.claimToken!) : eq(j.claimToken!, row.claimToken as string))
      const set = { status: "dead_letter", lastError: LEASE_EXPIRED_ON_FINAL_ATTEMPT, completedAt: sql`now()`, leaseOwner: null, claimToken: null, leaseExpiresAt: null }
      if (this.executionHistory === "required") {
        // A history failure leaves the job running (the whole transition rolled back); the next claim retries it.
        await this.atomicTransition({ where: fence, token, set: { ...set, claimToken: token }, status: "dead_letter", attempt, workerId, error: LEASE_EXPIRED_ON_FINAL_ATTEMPT, jobId: row.id as string, now: new Date() })
        continue
      }
      const result = await this.db.update(this.jobsTable).set(set).where(fence)
      if (getAffectedRows(result) > 0) await this.recordExecution(row.id as string, "dead_letter", attempt, workerId, LEASE_EXPIRED_ON_FINAL_ATTEMPT, new Date())
    }
  }

  /**
   * Begins the attempt of a reservation: counts it and stamps startedAt, fenced on worker, token, a live lease and an
   * unstarted reservation, so it applies once and never for a stale claim.
   */
  async start(args: StartJobArgs): Promise<JobStartResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    assertDurableIdentifier(fence.owner, "workerId", 100)
    const j = this.jobs
    const owned = and(eq(j.id!, args.jobId), eq(j.leaseOwner!, fence.owner), eq(j.claimToken!, fence.token), eq(j.status!, "running"))
    const rows = await this.db.update(this.jobsTable).set({ attempts: sql`${j.attempts!} + 1`, startedAt: args.now ?? sql`now()` })
      .where(and(owned, isNull(j.startedAt!), lt(j.attempts!, j.maxAttempts!), gt(j.leaseExpiresAt!, sql`now()`))).returning<Record<string, unknown>>()
    if (rows[0]) return { applied: true, job: toStoredJob(rows[0]) }
    // Not applied: the claim is current but already started (or has no attempt left) versus lost.
    const current = await this.db.select().from(this.jobsTable).where(and(owned, gt(j.leaseExpiresAt!, sql`now()`))).limit(1)
    return { applied: false, reason: current[0] ? "INVALID_STATE" : FENCED_OUT }
  }

  async renewLease(args: RenewLeaseArgs): Promise<boolean> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return false
    assertDurableIdentifier(fence.owner, "workerId", 100)
    const durationMs = args.extendByMs
    if (!Number.isFinite(durationMs) || durationMs <= 0) return false
    // Renewal only ever moves the expiry forward: a shorter extension than the time left must not shorten the lease.
    const leaseExpiresAt = sql`GREATEST(${this.jobs.leaseExpiresAt!}, now() + (${durationMs} * interval '1 millisecond'))`
    const result = await this.db.update(this.jobsTable).set({ leaseExpiresAt }).where(and(
        eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token),
         eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, sql`now()`),
     ))
    return getAffectedRows(result) > 0
  }

  /** The jobs a prune selects: terminal, completed longer ago than the window by the database clock. The prune and its dry-run count both use it. */
  private expiredJobs(completedTtlMs: number) {
    return and(inArray(this.jobs.status!, [...TERMINAL_JOB_STATUSES]), sql`${this.jobs.completedAt!} < now() - (${completedTtlMs} * interval '1 millisecond')`)
  }

  /** Dry run: how many jobs `prune` would select now (its own condition), at most `cap`; reads only, takes no lock. */
  async countPrunable(request: JobPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { completedTtlMs } = validateJobPrune(request)
    const id = this.jobs.id!
    // The bound sits inside ARRAY(...) exactly as in `prune`, so the count reads at most `cap` rows however large the backlog is.
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(this.jobsTable).where(sql`${id} = ANY(ARRAY(SELECT ${id} FROM ${this.jobsTable} WHERE ${this.expiredJobs(completedTtlMs)} AND ${tenantNotHeld(pgHoldTables(getTableConfig(this.jobsTable as never).schema), (this.jobs as Record<string, AnyColumn | undefined>).tenantId)} LIMIT ${request.cap}))`).limit(1) as Array<{ n: unknown }>
    return pruneCountOf(Number(row?.n), request.cap)
  }

  /**
   * Deletes up to `limit` terminal jobs whose `completedAt` is older than `completedTtlMs` by the database clock, then
   * their execution history. Jobs go first: a crash in between leaves only history rows without a job, which the
   * bounded orphan sweep of the next call that deletes jobs removes. ARRAY(...) runs the SKIP LOCKED subquery once, so the limit holds.
   */
  async prune(request: JobPruneRequest): Promise<JobPruneResult> {
    const { completedTtlMs, limit } = validateJobPrune(request)
    const id = this.jobs.id!
    const tables = pgHoldTables(getTableConfig(this.jobsTable as never).schema)
    const tenant = (this.jobs as Record<string, AnyColumn | undefined>).tenantId
    const expired = this.expiredJobs(completedTtlMs)
    // The holds are read where the rows are picked and locked. The outer condition runs in the same statement on the same snapshot,
    // so reading them there again could not find another hold; it would only cost one more lookup per row.
    const removed = await this.db.delete(this.jobsTable)
      .where(sql`${id} = ANY(ARRAY(SELECT ${id} FROM ${this.jobsTable} WHERE ${expired} AND ${tenantNotHeld(tables, tenant)} LIMIT ${limit} FOR UPDATE SKIP LOCKED)) AND ${expired}`)
      .returning<{ id: string }>({ id })
    // The orphan sweep reads the execution history without an index that could serve it, so it runs only after a batch that deleted jobs
    // (the only way a crash between the two deletes leaves orphans); an idle prune costs one indexed read of `jobs`.
    if (removed.length > 0) {
      await this.db.delete(this.executionsTable).where(inArray(this.execJobId, removed.map((row) => row.id)))
      await this.db.delete(this.executionsTable).where(sql`${this.execId} = ANY(ARRAY(SELECT ${this.execId} FROM ${this.executionsTable} WHERE NOT EXISTS (SELECT 1 FROM ${this.jobsTable} WHERE ${id} = ${this.execJobId}) AND ${sql.raw(notHeld(tables, "any"))} LIMIT ${limit}))`)
    }
    return { deleted: removed.length }
  }

  async markSucceeded(args: CompleteJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    const now = new Date()
    const token = uuidv7()
    const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, sql`now()`))
    if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: "succeeded", resultPayload: args.result ? JSON.stringify(args.result) : null, completedAt: now, leaseOwner: null, claimToken: token, leaseExpiresAt: null }, status: "succeeded", attempt: args.attempt, workerId: fence.owner, jobId: args.jobId, now })
    const result = await this.db.update(this.jobsTable).set({ status: "succeeded", resultPayload: args.result ? JSON.stringify(args.result) : null, completedAt: now, leaseOwner: null, claimToken: null, leaseExpiresAt: null }).where(where)
    const affected = getAffectedRows(result) > 0
    if (!affected) return { applied: false, reason: FENCED_OUT }
    const history = await this.recordExecution(args.jobId, "succeeded", args.attempt, fence.owner, undefined, now)
    return { applied: true, transitionToken: history.token }
  }

  async markRetrying(args: RetryJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
      const now = new Date()
       const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), lt(this.jobs.attempts!, this.jobs.maxAttempts!), inArray(this.jobs.status!, ["running"]), gt(this.jobs.leaseExpiresAt!, sql`now()`))
       const token = uuidv7()
       if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: "retrying", nextAttemptAt: args.nextAttemptAt, lastError: pgText(args.error), leaseOwner: null, claimToken: token, leaseExpiresAt: null }, status: "retrying", attempt: args.attempt, workerId: fence.owner, error: args.error, jobId: args.jobId, now })
       const result = await this.db.update(this.jobsTable).set({ status: "retrying", nextAttemptAt: args.nextAttemptAt, lastError: pgText(args.error), leaseOwner: null, claimToken: null, leaseExpiresAt: null }).where(where)
    const affected = getAffectedRows(result) > 0
     if (!affected) return { applied: false, reason: FENCED_OUT }
       const history = await this.recordExecution(args.jobId, "retrying", args.attempt, fence.owner, args.error, now)
     return { applied: true, transitionToken: history.token }
  }

  /** Gives a live claim back without consuming an attempt: a started claim's attempt is returned, a reservation had none. */
  async release(args: ReleaseJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, sql`now()`))
    const result = await this.db.update(this.jobsTable).set({ status: "retrying", attempts: sql`CASE WHEN ${this.jobs.startedAt!} IS NOT NULL AND ${this.jobs.attempts!} > 0 THEN ${this.jobs.attempts!} - 1 ELSE ${this.jobs.attempts!} END`, nextAttemptAt: args.nextAttemptAt, lastError: pgText(args.reason.slice(0, 512)), leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(where)
    return getAffectedRows(result) > 0 ? { applied: true } : { applied: false, reason: FENCED_OUT }
  }

  async markFailed(args: FailJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    const now = new Date()
       const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, sql`now()`))
       const token = uuidv7()
       if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: args.status, lastError: pgText(args.error), completedAt: now, leaseOwner: null, claimToken: token, leaseExpiresAt: null }, status: args.status, attempt: args.attempt, workerId: fence.owner, error: args.error, jobId: args.jobId, now })
       const result = await this.db.update(this.jobsTable).set({ status: args.status, lastError: pgText(args.error), completedAt: now, leaseOwner: null, claimToken: null, leaseExpiresAt: null }).where(where)
    const affected = getAffectedRows(result) > 0
     if (!affected) return { applied: false, reason: FENCED_OUT }
       const history = await this.recordExecution(args.jobId, args.status, args.attempt, fence.owner, args.error, now)
     return { applied: true, transitionToken: history.token }
  }

  async cancel(args: CancelJobArgs): Promise<JobTransitionResult> {
      const conditions = [eq(this.jobs.id!, args.jobId), ne(this.jobs.status!, "succeeded"), ne(this.jobs.status!, "cancelled"), ne(this.jobs.status!, "dead_letter"), ne(this.jobs.status!, "failed")]
    conditions.push(...this.requesterFilters(args.requester))
       const now = new Date()
       if (this.executionHistory === "required") {
         const token = uuidv7()
         try {
            // The attempt is read from the job row inside the same transaction,
            // after the fenced UPDATE locked it, so it cannot drift.
            const historyValues = this.historyValues({
              id: token, jobId: args.jobId, attempt: sql`(SELECT ${this.jobs.attempts!} FROM ${this.jobsTable} WHERE ${this.jobs.id!} = ${args.jobId})`,
              workerId: "cancellation", status: "cancelled", error: args.reason, now,
            })
            const result = await this.db.atomicJobTransition!({
              updateTable: this.jobsTable,
              updateSet: { status: "cancelled", completedAt: now, lastError: args.reason === undefined ? null : pgText(args.reason), leaseOwner: null, claimToken: token, leaseExpiresAt: null },
              updateWhere: and(...conditions),
              historyTable: this.executionsTable,
              historyValues,
              historyWhere: eq(this.jobs.claimToken!, token),
            })
           return result.applied ? { applied: true, transitionToken: token } : { applied: false, reason: "INVALID_STATE" }
         } catch (error) {
           return historyFailure(error)
         }
       }
       // Best effort: the fenced UPDATE decides first, so a lost race never leaves a history row for a state that did not
      // change. The cancelled row is terminal and immutable, so the attempt read after it is exact.
      const result = await this.db.update(this.jobsTable).set({ status: "cancelled", completedAt: now, lastError: args.reason === undefined ? null : pgText(args.reason), leaseOwner: null, claimToken: null, leaseExpiresAt: null }).where(and(...conditions))
      if (getAffectedRows(result) === 0) return { applied: false, reason: "INVALID_STATE" }
      const rows = await this.db.select().from(this.jobsTable).where(eq(this.jobs.id!, args.jobId)).limit(1)
      const attempt = ((rows[0] as Record<string, unknown> | undefined)?.attempts as number | undefined) ?? 0
      const history = await this.recordExecution(args.jobId, "cancelled", attempt, "cancellation", args.reason, now)
      return { applied: true, transitionToken: history.token }
  }


  /** Newest first by job id (uuid v7, time-ordered), inside the requester's scope; see JobAdminPort. */
  async list(args: ListJobsArgs): Promise<JobPage> {
    const page = validateJobList(args)
    const conditions = [...this.requesterFilters(args.requester)]
    if (page.status !== undefined) conditions.push(eq(this.jobs.status!, page.status))
    if (page.jobType !== undefined) conditions.push(eq(this.jobs.jobType!, page.jobType))
    if (page.cursor !== undefined) conditions.push(lt(this.jobs.id!, page.cursor))
    const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).orderBy(desc(this.jobs.id!)).limit(page.limit + 1).offset(0)
    const { items, nextCursor } = pageFromRows(rows.map((row: unknown) => toStoredJob(row as Record<string, unknown>)), page.limit, (job) => job.id)
    return { jobs: items, nextCursor }
  }

  /** One compare-and-set on status and scope: a job a worker holds (running) or any non-failed job is never touched. See JobAdminPort. */
  async requeue(args: RequeueJobArgs): Promise<JobTransitionResult> {
    const result = await this.db.update(this.jobsTable)
      .set({ status: "pending", attempts: 0, nextAttemptAt: sql`now()`, startedAt: null, completedAt: null, resultPayload: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
      .where(and(eq(this.jobs.id!, args.jobId), inArray(this.jobs.status!, [...REQUEUEABLE_JOB_STATUSES]), ...this.requesterFilters(args.requester)))
    return getAffectedRows(result) > 0 ? { applied: true } : { applied: false, reason: "INVALID_STATE" }
  }

  async queueStats(args: { requester: GetJobByIdArgs["requester"]; reach?: "all-tenants"; limit: number; now?: Date }): Promise<QueueStats> {
    assertQueueStatsLimit(args.limit)
    const reach = args.reach === undefined ? undefined : validateJobClaimFairness({ reach: args.reach }, args.requester).reach
    const j = this.jobs
    const due = sql`COALESCE(${j.nextAttemptAt ?? j.runAt!}, ${j.runAt!})`
    const now = sql.param(args.now ?? new Date(), j.runAt!)
    // The literal status list is the predicate of jobs_waiting_idx: one range of that index, in due order.
    const rows = await this.db.select({ due: due.mapWith(j.runAt!) }).from(this.jobsTable).where(and(sql`${j.status!} IN ('pending', 'retrying')`, sql`${due} <= ${now}`, this.claimScope(args.requester, reach))).orderBy(sql`${due}`).limit(args.limit).offset(0)
    const times = (rows as { due: Date }[]).map((row) => row.due)
    return summarizeQueue(times, args.limit)
  }

  async countWithoutAuthority(args: { requester: GetJobByIdArgs["requester"]; reach?: "all-tenants" }): Promise<number> {
    const reach = args.reach === undefined ? undefined : validateJobClaimFairness({ reach: args.reach }, args.requester).reach
    if (!this.jobs.authority) return 0
    // Bounded: the inner SELECT stops after AUTHORITY_GAP_PROBE_LIMIT rows, so the cost does not grow with the backlog.
    const waiting = and(inArray(this.jobs.status!, ["pending", "retrying"]), isNull(this.jobs.authority), this.claimScope(args.requester, reach))
    const rows = await this.db.select({ waiting: sql<number>`count(*)` }).from(this.jobsTable).where(sql`${this.jobs.id!} IN (SELECT ${this.jobs.id!} FROM ${this.jobsTable} WHERE ${waiting} LIMIT ${AUTHORITY_GAP_PROBE_LIMIT})`).limit(1)
    return Number((rows[0] as { waiting?: unknown } | undefined)?.waiting ?? 0)
  }

  async findPending(args: FindPendingArgs): Promise<StoredJob[]> {
     const conditions = [inArray(this.jobs.status!, ["pending", "retrying"])]
     conditions.push(...this.requesterFilters(args.requester))
     if (args.jobType) conditions.push(eq(this.jobs.jobType!, args.jobType))
     const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).orderBy(sql`${asc(this.jobs.priority!)}, ${asc(this.jobs.createdAt!)}`).limit(args.limit ?? 100).offset(0)
    return rows.map((row: unknown) => toStoredJob(row as Record<string, unknown>))
  }

  private async recordExecution(jobId: string, status: string, attempt: number, workerId: string, error: string | undefined, now: Date): Promise<{ token: string; error?: string }> {
    const token = uuidv7()
    try {
      await this.db.insert(this.executionsTable).values(this.historyValues({ id: token, jobId, attempt, workerId, status, error, now }))
      return { token }
    } catch (historyError) {
      if (this.executionHistory === "required") return { token, error: historyFailure(historyError).historyError! }
      return { token }
    }
  }

  private async atomicTransition(args: { where: ReturnType<typeof and>; token: string; set: Record<string, unknown>; status: string; attempt: number; workerId: string; error?: string | undefined; jobId: string; now: Date }): Promise<JobTransitionResult> {
    try {
      const historyValues = this.historyValues({ id: args.token, jobId: args.jobId, attempt: args.attempt, workerId: args.workerId, status: args.status, error: args.error, now: args.now })
      const result = await this.db.atomicJobTransition!({
        updateTable: this.jobsTable,
        updateSet: args.set,
        updateWhere: args.where,
        historyTable: this.executionsTable,
        historyValues,
        historyWhere: eq(this.jobs.claimToken!, args.token),
      })
      return result.applied ? { applied: true, transitionToken: args.token } : { applied: false, reason: FENCED_OUT }
    } catch (error) {
      return historyFailure(error)
    }
  }
}

export function createDrizzleJobStore(db: DrizzleSessionLike, config: DrizzleJobStoreConfig): DrizzleJobStore {
  return withSchemaGuard(new DrizzleJobStore(db, config), config.schemaGuard)
}
