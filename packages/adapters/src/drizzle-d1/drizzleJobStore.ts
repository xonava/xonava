import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { withoutNul } from "../drizzle-shared/withoutNul"
import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext, encodeStoredTraceContext } from "@xonava/core/telemetry"
import { D1_HOLD_TABLES, notHeld, tenantNotHeld } from "../drizzle-shared/holdGuard"
import { withSchemaGuard, type SchemaGuard } from "@xonava/core/bootstrap"
import { resolveNumberSetting } from "@xonava/core/domain"
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, lt, ne, or, sql, type AnyColumn, type SQL } from "drizzle-orm"
import { d1ClaimTokens } from "./d1ClaimTokens"
import { ConfigurationError, ConflictError, FENCED_OUT, createFencingToken, fencingResource } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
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
import { assertRequesterCanEnqueueScope, assertJobScopeCanEnqueue, assertDurableJob, assertDurableIdentifier, requesterJobScope, requesterTenantId, scheduleCorrelationId, CorruptJobMetadataError, JobIdempotencyConflictError } from "@xonava/core/execution"
import { claimFairly, fairClaim, FairClaimCursors, validateJobClaimFairness, type FairClaimDriver } from "@xonava/core/execution"
import { groupPriorities, openJobs, tenantPairs } from "../drizzle-shared/fairWalk"
import { REQUEUEABLE_JOB_STATUSES, validateJobList, type JobAdminPort, type JobPage, type ListJobsArgs, type RequeueJobArgs } from "@xonava/core/execution"
import { pageFromRows } from "@xonava/core/domain"
import { TERMINAL_JOB_STATUSES, validateJobPrune, type JobPruneRequest, type JobPruneResult, type JobRetentionPort } from "@xonava/core/execution"
import { buildJobFingerprintInput, decodeStoredJobMaxAttempts, encodeStoredJobMaxAttempts, fingerprintJob, jobFingerprintMatches } from "@xonava/core/execution"
import { AUTHORITY_GAP_PROBE_LIMIT, assertAuthorityColumn, readStoredAuthority } from "../drizzle-shared/executionAuthority"
import { encodeEnqueueAuthority } from "@xonava/core/execution"
import { decodePersistedJobFingerprint, decodePersistedJobScope, encodeJobScope, jobIdempotencyScope, readPersistedScopeKey, requesterIdempotencyScope } from "../drizzle-shared/jobScope"
import { uuidv7 } from "uuidv7"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { d1ColumnCutoff, d1ColumnInputValue, d1ColumnKey, d1CurrentEpochMilliseconds, d1DriverValue, d1EpochMillisecondsAfter, getAffectedRows } from "./d1Utils"
import { isUniqueViolation, normalizeDrizzleError } from "../drizzle-shared/errors"

const DEFAULT_LIST_LIMIT = 100

export interface DrizzleJobStoreConfig {
  jobsTable: AnySQLiteTable
  executionsTable: AnySQLiteTable
  executionHistory?: "best_effort" | "required"
  /** Final-attempt jobs whose lease expired that one claim moves to dead_letter (default 100, 1 to 1000). A larger sweep clears a backlog faster and holds the claim longer. */
  deadLetterSweepLimit?: number
  columnMap: {
    jobs: DrizzleColumnMap
    executions: DrizzleColumnMap
  }
  /**
   * A schema guard (for example `createD1SchemaGuard(...)`). Every method awaits it before it runs, so the first operation checks the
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

/** Sanitized execution-history failure: a framework error code only, never provider text (SQL, table or column names). */
function historyFailure(error: unknown): string {
  return `Execution history persistence failed (${normalizeDrizzleError(error, "d1").code})`
}

/** The order a claim hands its jobs back in: the claim order of the queue. */
function byClaimOrder(left: StoredJob, right: StoredJob): number {
  return left.priority - right.priority || left.runAt.getTime() - right.runAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

/** Most exhausted expired leases dead-lettered by one claimDue call; the rest wait for the next call. */
const DEFAULT_DEAD_LETTER_SWEEP_LIMIT = 100

/** Lease expired while the final attempt was running: no attempt is left to reclaim. */
const LEASE_EXPIRED_FINAL_ATTEMPT = "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT"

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
    runAt: new Date(row.runAt as number),
    nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt as number) : null,
    leaseOwner: (row.leaseOwner as string) ?? null,
    leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt as number) : null,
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
    createdAt: new Date(row.createdAt as number),
    startedAt: row.startedAt ? new Date(row.startedAt as number) : null,
    completedAt: row.completedAt ? new Date(row.completedAt as number) : null,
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
    this.deadLetterSweepLimit = resolveNumberSetting("deadLetterSweepLimit", { default: DEFAULT_DEAD_LETTER_SWEEP_LIMIT, min: 1, max: 1000 }, config.deadLetterSweepLimit)
    if (this.executionHistory === "required" && typeof this.db.atomicJobTransition !== "function") {
      throw new ConfigurationError("executionHistory 'required' requires a session that provides atomicJobTransition")
    }
    for (const column of DrizzleJobStore.REQUIRED_JOB_COLUMNS) {
      if (!this.jobs[column]) {
        throw new ConfigurationError(`Job store is missing the required '${column}' column in its column map, so jobs could not be stored. Fix: map '${column}' to a table column (see the reference schema).`)
      }
    }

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
  }

  /** Reserve/start is always on; terminal history is atomic exactly when `executionHistory` is "required" (one D1 batch). */
  get capabilities(): JobStoreCapabilities {
    return { reserveStart: true, atomicTerminalHistory: this.executionHistory === "required", tenantFairness: true }
  }

  /** Where each dispatcher's tenant ring stands (fair claims only). */
  private readonly fairCursors = new FairClaimCursors()
  private readonly jobsTable: AnySQLiteTable
  private readonly executionsTable: AnySQLiteTable
  private readonly executionHistory: "best_effort" | "required"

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
      const id = uuidv7()
      const insertion = this.db.insert(this.jobsTable).values({
        id, jobType: job.jobType, jobVersion: job.jobVersion, tenantId, scope, ...scopeKeyValue, ...authorityValue, ...traceValue,
        payload: JSON.stringify(job.payload), status: "pending", priority: job.priority ?? 0,
        attempts: 0, maxAttempts: encodeStoredJobMaxAttempts(job.maxAttempts), runAt, nextAttemptAt: runAt,
        idempotencyKey: job.idempotencyKey, idempotencyScope, ...(this.jobs.fingerprint ? { fingerprint } : {}), correlationId: job.correlationId ?? null,
        metadata: job.metadata ? JSON.stringify(job.metadata) : null, claimToken: null, partitionKey: job.partitionKey ?? null, createdAt: now,
      })
      // INSERT … ON CONFLICT DO NOTHING keeps the duplicate path free of
      // provider errors; the row is then read back by (scope, key). Sessions
      // without conflict-clause support fall back to unique-violation detection
      // along the whole cause chain (D1 wraps errors in DrizzleQueryError).
      try {
        const conflictAware = insertion as { onConflictDoNothing?: () => unknown }
        await (typeof conflictAware.onConflictDoNothing === "function" ? conflictAware.onConflictDoNothing() : insertion)
      } catch (err) {
        if (!isUniqueViolation(err, "d1")) throw normalizeDrizzleError(err, "d1")
      }
      const existing = await this.db.select().from(this.jobsTable).where(and(
        eq(this.jobs.idempotencyScope!, idempotencyScope),
        eq(this.jobs.idempotencyKey!, job.idempotencyKey),
      )).limit(1)
      const row = existing[0] as Record<string, unknown> | undefined
      if (!row) throw new ConflictError("Job could not be enqueued because it conflicts with an existing record")
      if (row.id === id) return toStoredJob(row)
      const existingFingerprint = row.fingerprint
      if (typeof existingFingerprint !== "string" || existingFingerprint.length === 0) {
        throw new Error("Stored job fingerprint is missing; migrate fingerprints before replaying jobs.")
      }
      if (!(await jobFingerprintMatches(existingFingerprint, fingerprintInput))) throw new JobIdempotencyConflictError(idempotencyScope, job.idempotencyKey)
      return toStoredJob(row)
    }
    const id = uuidv7()
    try {
    await this.db.insert(this.jobsTable).values({
      id, jobType: job.jobType, jobVersion: job.jobVersion, tenantId, scope, ...scopeKeyValue, ...authorityValue, ...traceValue,
      payload: JSON.stringify(job.payload), status: "pending", priority: job.priority ?? 0,
      attempts: 0, maxAttempts: encodeStoredJobMaxAttempts(job.maxAttempts), runAt, nextAttemptAt: runAt,
      idempotencyKey: job.idempotencyKey ?? null, idempotencyScope, ...(this.jobs.fingerprint ? { fingerprint } : {}), correlationId: job.correlationId ?? null,
       metadata: job.metadata ? JSON.stringify(job.metadata) : null, claimToken: null, partitionKey: job.partitionKey ?? null, createdAt: now,
    })
    } catch (err) { throw normalizeDrizzleError(err, "d1") }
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

  /** Column of the jobs table qualified by a subquery alias, using its physical name. */
  private aliased(alias: string, column: AnyColumn): SQL {
    return sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`
  }

  /** Same scope, tenant and partition as the outer job row, excluding the row itself. */
  private samePartition(alias: string): SQL {
    const j = this.jobs
    return sql`${this.aliased(alias, j.partitionKey!)} = ${j.partitionKey!} AND ${this.aliased(alias, j.scope!)} = ${j.scope!} AND ${this.aliased(alias, j.tenantId!)} IS ${j.tenantId!}${j.scopeKey ? sql` AND ${this.aliased(alias, j.scopeKey)} IS ${j.scopeKey}` : sql``} AND ${this.aliased(alias, j.id!)} <> ${j.id!}`
  }

  async claimDue(args: ClaimDueJobsArgs): Promise<StoredJob[]> {
    assertDurableIdentifier(args.workerId, "workerId", 100)
    // A non-positive or non-integral limit claims nothing (SQLite would treat LIMIT -1 or NULL as unbounded).
    if (!Number.isSafeInteger(args.limit) || args.limit <= 0) return []
    if (args.fairness !== undefined) return this.claimFairDue(args)
    const now = args.now ?? new Date()
    const leaseExpiresAt = d1EpochMillisecondsAfter(args.leaseDurationMs)
    const j = this.jobs
    const needAuthority = args.requireAuthority === true
    if (needAuthority) assertAuthorityColumn(Boolean(j.authority), "Job store column map")
    const requesterScope = this.requesterFilters(args.requester)
    const scope = requesterScope.length > 0 ? and(...requesterScope) : undefined
    await this.deadLetterExhaustedLeases(scope, now)
    const { due, noRunningSibling, eligibleIn } = this.claimParts(needAuthority, now, scope)
    const eligible = eligibleIn(undefined)
    const order = sql`${asc(this.jobs.priority!)}, ${asc(this.jobs.runAt!)}, ${asc(this.jobs.id!)}`
    const inOrder = (rows: StoredJob[]) => rows.sort(byClaimOrder)
    const reserve = (claimToken: unknown) => ({ status: "running", leaseOwner: args.workerId, leaseExpiresAt, claimToken, startedAt: null, nextAttemptAt: null })
    if (typeof this.db.updateReturning === "function") {
      // One statement, one round trip however many rows it claims: the candidate ids (partition heads only, in claim order,
      // limited) are claimed in place with a per-row token and read back by RETURNING. The due and sibling checks are
      // repeated in the UPDATE so a row another writer changed in between is left alone.
      const candidates = sql`SELECT ${j.id!} FROM ${this.jobsTable} WHERE ${eligible} ORDER BY ${order} LIMIT ${args.limit}`
      const claimed = await this.db.updateReturning(this.jobsTable, reserve(sql`lower(hex(randomblob(16)))`), and(sql`${j.id!} IN (${candidates})`, due, ...(scope ? [scope] : []), noRunningSibling))
      return inOrder(claimed.map((row) => toStoredJob(row as Record<string, unknown>)))
    }
    // A session without UPDATE ... RETURNING claims the candidates one by one and reads them back.
    const candidates = await this.db.select({ id: this.jobs.id! }).from(this.jobsTable).where(eligible).orderBy(order).limit(args.limit).offset(0)
    const claimedIds: string[] = []
    const claimTokens = new Map<string, string>()
    for (const row of candidates as { id: string }[]) {
      const claimToken = uuidv7()
      const result = await this.db.update(this.jobsTable).set(reserve(claimToken)).where(and(eq(this.jobs.id!, row.id), due, ...(scope ? [scope] : []), noRunningSibling))
      if (getAffectedRows(result) > 0) {
        claimedIds.push(row.id)
        claimTokens.set(row.id, claimToken)
      }
    }
    if (claimedIds.length === 0) return []
    const batch = d1ClaimTokens(claimTokens)
    const claimed = await this.db.select().from(this.jobsTable).where(and(
      // Read back by the fresh claim token only: a short lease that elapsed meanwhile must not hide the reservation.
      batch.claimed(this.jobs.id!), eq(this.jobs.claimToken!, batch.tokenOf(this.jobs.id!)), eq(this.jobs.leaseOwner!, args.workerId),
    )).limit(claimedIds.length)
    return claimed.map((row: unknown) => toStoredJob(row as Record<string, unknown>))
  }

  /**
   * The conditions of a claim, shared by the plain and the fair claim: what is due, that a job has no running partition sibling, and that it is the
   * head of its partition. `eligibleIn(group)` is all of them with the requester's scope and, for a fair claim, one fairness group.
   */
  private claimParts(needAuthority: boolean, now: Date, scope: SQL | undefined) {
    const j = this.jobs
    // SQLite uses a partial index only when a top-level term of the WHERE spells the index predicate, so the open-status
    // test is stated once more here, in the same literal form as `jobs_claim_idx`; it is implied by the arms below.
    const claimable = sql`${j.status!} IN ('pending', 'retrying', 'running')`
    const due = and(claimable, or(
      and(inArray(this.jobs.status!, ["pending", "retrying"]), lte(this.jobs.nextAttemptAt ?? this.jobs.runAt!, now), lt(this.jobs.attempts!, this.jobs.maxAttempts!)),
      and(eq(this.jobs.status!, "running"), lt(this.jobs.attempts!, this.jobs.maxAttempts!), lt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds())),
    ), ...(needAuthority ? [isNotNull(j.authority!)] : []))
    // queue-overlap serialization: at most one job of the same partition (within the same scope and tenant) may be
    // running at a time. The NOT EXISTS is evaluated inside the claim UPDATE, so it atomically fences two workers
    // racing to claim the same partition.
    // A job with no partition key has no siblings (NULL never equals), so both partition checks are skipped for it instead of probing per row.
    const noRunningSibling = sql`(${j.partitionKey!} IS NULL OR NOT EXISTS (SELECT 1 FROM ${this.jobsTable} sibling WHERE ${this.samePartition("sibling")} AND ${this.aliased("sibling", j.status!)} = 'running' AND ${this.aliased("sibling", j.leaseExpiresAt!)} > ${d1CurrentEpochMilliseconds()}))`
    const dueNow = d1DriverValue(j.nextAttemptAt ?? j.runAt!, now)
    const dueFor = (alias: string) => sql`${needAuthority ? sql`${this.aliased(alias, j.authority!)} IS NOT NULL AND ` : sql``}((${this.aliased(alias, j.status!)} IN ('pending', 'retrying') AND ${this.aliased(alias, j.attempts!)} < ${this.aliased(alias, j.maxAttempts!)} AND ${this.aliased(alias, j.nextAttemptAt ?? j.runAt!)} <= ${dueNow})
      OR (${this.aliased(alias, j.status!)} = 'running' AND ${this.aliased(alias, j.attempts!)} < ${this.aliased(alias, j.maxAttempts!)} AND ${this.aliased(alias, j.leaseExpiresAt!)} < ${d1CurrentEpochMilliseconds()}))`
    // Only the head of each partition is a candidate, so a busy partition can neither fill the LIMIT (starving jobs
    // of other partitions behind it) nor have two of its jobs selected in one batch.
    const isPartitionHead = sql`(${j.partitionKey!} IS NULL OR NOT EXISTS (SELECT 1 FROM ${this.jobsTable} ahead WHERE ${this.samePartition("ahead")} AND ${dueFor("ahead")}
      AND (${this.aliased("ahead", j.priority!)}, ${this.aliased("ahead", j.runAt!)}, ${this.aliased("ahead", j.id!)}) < (${j.priority!}, ${j.runAt!}, ${j.id!})))`
    const eligibleIn = (group: SQL | undefined) => and(due, ...(scope ? [scope] : []), ...(group ? [group] : []), noRunningSibling, isPartitionHead)
    return { due, noRunningSibling, eligibleIn }
  }

  /**
   * The fair claim (opt-in): the slots are shared across the tenants that have due work (`fairClaim`), each tenant's share claimed by the plain claim's own
   * statement narrowed to that tenant, so order, partition heads, authority and leases are exactly the plain claim's. `maxRunningPerTenant` is counted inside
   * that same UPDATE (the LIMIT of its candidates is the share or the room left under the limit, whichever is smaller), and a D1 statement is atomic, so two
   * dispatchers never lift a tenant over it.
   */
  /** The rows a requester's claim or probe covers: its own scope, or with `reach: "all-tenants"` (a system requester only) system and tenant jobs. */
  private claimScope(requester: ClaimDueJobsArgs["requester"], reach: "all-tenants" | undefined): SQL | undefined {
    return reach === "all-tenants" ? inArray(this.jobs.scope!, ["system", "tenant"]) : and(...this.requesterFilters(requester))
  }

  private async claimFairDue(args: ClaimDueJobsArgs): Promise<StoredJob[]> {
    const fairness = validateJobClaimFairness(args.fairness, args.requester)
    if (typeof this.db.updateReturning !== "function") {
      throw new ConfigurationError("A fair claim needs a session with updateReturning (createDrizzleSession provides it), so that one statement claims a tenant's share and counts its limit. Fix: build the job store over a D1 session from the adapter.")
    }
    const j = this.jobs
    const now = args.now ?? new Date()
    const needAuthority = args.requireAuthority === true
    if (needAuthority) assertAuthorityColumn(Boolean(j.authority), "Job store column map")
    const cap = fairness.maxRunningPerTenant
    const scope = this.claimScope(args.requester, fairness.reach)
    await this.deadLetterExhaustedLeases(scope, now)
    const { due, noRunningSibling, eligibleIn } = this.claimParts(needAuthority, now, scope)
    const leaseExpiresAt = d1EpochMillisecondsAfter(args.leaseDurationMs)
    const order = sql`${asc(j.priority!)}, ${asc(j.runAt!)}, ${asc(j.id!)}`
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
        const found = await this.db.select({ t: sql<string>`due_walk.t` }).from(walk as never)
          .where(sql`due_walk.p IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} WHERE ${takeable(and(sql`${j.tenantId!} = due_walk.t`, sql`${j.priority!} = due_walk.p`))})`).limit(count) as { t: string }[]
        return found.map((row) => row.t)
      },
      nextPriority: async (group, after) => {
        const walk = groupPriorities(table, columns, this.tenantFilter(group), after)
        const found = await this.db.select({ p: sql<number>`due_walk.p` }).from(walk as never)
          .where(sql`due_walk.p IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} WHERE ${takeable(and(this.tenantFilter(group), sql`${j.priority!} = due_walk.p`))})`).limit(1) as { p: number }[]
        return found[0] === undefined ? undefined : Number(found[0].p)
      },
      claimPriority: async (group, priority, quota) => {
        // SQLite reads a LIMIT that is a scalar expression; max(0, ...) keeps a negative room from meaning "no limit".
        const take = cap === undefined || group === null ? sql`${quota}`
          : sql`max(0, min(${quota}, ${cap} - (SELECT count(*) FROM ${table} running WHERE ${this.aliased("running", j.scope!)} = 'tenant' AND ${this.aliased("running", j.tenantId!)} = ${group} AND ${this.aliased("running", j.status!)} = 'running' AND ${this.aliased("running", j.leaseExpiresAt!)} > ${d1CurrentEpochMilliseconds()})))`
        const candidates = sql`SELECT ${j.id!} FROM ${table} WHERE ${takeable(and(this.tenantFilter(group), eq(j.priority!, priority)))} ORDER BY ${order} LIMIT ${take}`
        const rows = await this.db.updateReturning!(table, { status: "running", leaseOwner: args.workerId, leaseExpiresAt, claimToken: sql`lower(hex(randomblob(16)))`, startedAt: null, nextAttemptAt: null },
          and(sql`${j.id!} IN (${candidates})`, due, ...(scope ? [scope] : []), noRunningSibling))
        return rows.map((row) => toStoredJob(row as Record<string, unknown>)).sort(byClaimOrder)
      },
    }
    return claimFairly(this.fairCursors, args, (options) => fairClaim(driver, options))
  }

  /**
   * A running job whose lease expired (D1 clock) on its final attempt can never be reclaimed; dead-letter it with a
   * sanitized reason and clear the lease so it does not stay "running" forever. Its execution-history row is written
   * with the state change: in "required" mode as one D1 batch (atomic transition), otherwise as a best-effort insert after
   * the fenced UPDATE. Rows are handled one by one, each fenced on the token it was read with.
   */
  private async deadLetterExhaustedLeases(scope: SQL | undefined, now: Date): Promise<void> {
    const j = this.jobs
    const expired = and(eq(j.status!, "running"), lt(j.leaseExpiresAt!, d1CurrentEpochMilliseconds()), gte(j.attempts!, j.maxAttempts!), ...(scope ? [scope] : []))
    const rows = await this.db.select().from(this.jobsTable).where(expired).limit(this.deadLetterSweepLimit) as Record<string, unknown>[]
    for (const row of rows) {
      const token = uuidv7()
      const attempt = row.attempts as number
      const workerId = (row.leaseOwner as string | null) ?? "lease-expiry"
      const fence = and(expired, eq(j.id!, row.id as string), row.claimToken == null ? isNull(j.claimToken!) : eq(j.claimToken!, row.claimToken as string))
      const set = { status: "dead_letter", lastError: LEASE_EXPIRED_FINAL_ATTEMPT, completedAt: now, leaseOwner: null, leaseExpiresAt: null, claimToken: null }
      if (this.executionHistory === "required") {
        // A history failure rolls the whole batch back and leaves the job running; the next claim retries it.
        await this.atomicTransition({ where: fence, token, set: { ...set, claimToken: token }, status: "dead_letter", attempt, workerId, error: LEASE_EXPIRED_FINAL_ATTEMPT, jobId: row.id as string, now })
        continue
      }
      const result = await this.db.update(this.jobsTable).set(set).where(fence)
      if (getAffectedRows(result) > 0) await this.recordExecution(row.id as string, "dead_letter", attempt, workerId, LEASE_EXPIRED_FINAL_ATTEMPT, now)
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
    const set = { attempts: sql`${j.attempts!} + 1`, startedAt: args.now ?? new Date() }
    const where = and(owned, isNull(j.startedAt!), lt(j.attempts!, j.maxAttempts!), gt(j.leaseExpiresAt!, d1CurrentEpochMilliseconds()))
    let started: Record<string, unknown> | undefined
    if (typeof this.db.updateReturning === "function") {
      started = (await this.db.updateReturning(this.jobsTable, set, where))[0] as Record<string, unknown> | undefined
    } else if (getAffectedRows(await this.db.update(this.jobsTable).set(set).where(where)) > 0) {
      // The claim token is unchanged by start, so it still identifies the row; a cancel landing in between hides it.
      started = (await this.db.select().from(this.jobsTable).where(owned).limit(1))[0] as Record<string, unknown> | undefined
      if (!started) return { applied: false, reason: "INVALID_STATE" }
    }
    if (started) return { applied: true, job: toStoredJob(started) }
    const current = await this.db.select().from(this.jobsTable).where(and(owned, gt(j.leaseExpiresAt!, d1CurrentEpochMilliseconds()))).limit(1)
    return { applied: false, reason: current[0] ? "INVALID_STATE" : FENCED_OUT }
  }

  async renewLease(args: RenewLeaseArgs): Promise<boolean> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return false
    assertDurableIdentifier(fence.owner, "workerId", 100)
    const durationMs = args.extendByMs
    if (!Number.isFinite(durationMs) || durationMs <= 0) return false
    // Renewal only ever moves the expiry forward: a shorter extension than the time left must not shorten the lease.
    const leaseExpiresAt = sql`MAX(${this.jobs.leaseExpiresAt!}, ${d1EpochMillisecondsAfter(durationMs)})`
    const result = await this.db.update(this.jobsTable).set({ leaseExpiresAt }).where(and(
         eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds()),
    ))
    return getAffectedRows(result) > 0
  }

  /**
   * Deletes up to `limit` terminal jobs whose `completedAt` is older than `completedTtlMs` by the database clock, then
   * the execution history of the selected jobs that are gone. Jobs go first: a failure in between leaves only history
   * rows without a job, which the bounded orphan sweep of the next call that deletes jobs removes. The condition is re-checked on delete.
   */
  async prune(request: JobPruneRequest): Promise<JobPruneResult> {
    const { completedTtlMs, limit } = validateJobPrune(request)
    const id = this.jobs.id!
    const expired = and(inArray(this.jobs.status!, [...TERMINAL_JOB_STATUSES]), sql`${this.jobs.completedAt!} < ${d1ColumnCutoff(this.jobs.completedAt!, completedTtlMs, "D1 job retention requires an integer or timestamp completedAt column")}`)
    const unheld = tenantNotHeld(D1_HOLD_TABLES, (this.jobs as Record<string, AnyColumn | undefined>).tenantId)
    // In the order of the `(status, completed_at)` index, so the read stops after `limit` rows however large the backlog is
    // (an order by id reads and sorts all of it, and D1 bills by rows read).
    const selected = (await this.db.select({ id }).from(this.jobsTable).where(and(expired, unheld)).orderBy(sql`${this.jobs.status!}, ${this.jobs.completedAt!}, ${id}`).limit(limit).offset(0) as Array<{ id: string }>).map((row) => row.id)
    // The orphan sweep scans the execution history, so it runs only after a batch that deleted jobs (the only way a crash leaves orphans).
    if (selected.length === 0) return { deleted: 0 }
    // D1 binds at most 100 values in one statement, so the ids are deleted in groups that leave room for the window's own values.
    let deleted = 0
    for (let start = 0; start < selected.length; start += 90) {
      const ids = selected.slice(start, start + 90)
      deleted += getAffectedRows(await this.db.delete(this.jobsTable).where(and(inArray(id, ids), expired, unheld)))
      await this.db.delete(this.executionsTable).where(and(inArray(this.execJobId, ids), sql`NOT EXISTS (SELECT 1 FROM ${this.jobsTable} WHERE ${id} = ${this.execJobId})`))
    }
    await this.sweepOrphanHistory(limit)
    return { deleted }
  }

  private async sweepOrphanHistory(limit: number): Promise<void> {
    await this.db.delete(this.executionsTable).where(sql`${this.execId} IN (SELECT ${this.execId} FROM ${this.executionsTable} WHERE NOT EXISTS (SELECT 1 FROM ${this.jobsTable} WHERE ${this.jobs.id!} = ${this.execJobId}) AND ${sql.raw(notHeld(D1_HOLD_TABLES, "any"))} LIMIT ${limit})`)
  }

  async markSucceeded(args: CompleteJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    const now = new Date()
    const token = uuidv7()
    const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds()))
    if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: "succeeded", resultPayload: args.result ? JSON.stringify(args.result) : null, completedAt: now, leaseOwner: null, claimToken: token, leaseExpiresAt: null }, status: "succeeded", attempt: args.attempt, workerId: fence.owner, jobId: args.jobId, now })
      const result = await this.db.update(this.jobsTable).set({ status: "succeeded", resultPayload: args.result ? JSON.stringify(args.result) : null, completedAt: now, leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(where)
    const affected = getAffectedRows(result) > 0
     if (!affected) return { applied: false, reason: FENCED_OUT }
      const history = await this.recordExecution(args.jobId, "succeeded", args.attempt, fence.owner, undefined, now)
     return { applied: true, transitionToken: history.token }
  }

  async markRetrying(args: RetryJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
      const now = new Date()
       const token = uuidv7()
       const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), lt(this.jobs.attempts!, this.jobs.maxAttempts!), inArray(this.jobs.status!, ["running"]), gt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds()))
       if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: "retrying", nextAttemptAt: args.nextAttemptAt, lastError: withoutNul(args.error), leaseOwner: null, leaseExpiresAt: null, claimToken: token }, status: "retrying", attempt: args.attempt, workerId: fence.owner, error: args.error, jobId: args.jobId, now })
       const result = await this.db.update(this.jobsTable).set({ status: "retrying", nextAttemptAt: args.nextAttemptAt, lastError: withoutNul(args.error), leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(where)
    const affected = getAffectedRows(result) > 0
     if (!affected) return { applied: false, reason: FENCED_OUT }
      const history = await this.recordExecution(args.jobId, "retrying", args.attempt, fence.owner, args.error, now)
     return { applied: true, transitionToken: history.token }
  }

  /** Gives a live claim back without consuming an attempt: a started claim's attempt is returned, a reservation had none. */
  async release(args: ReleaseJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
    const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds()))
    const result = await this.db.update(this.jobsTable).set({ status: "retrying", attempts: sql`CASE WHEN ${this.jobs.startedAt!} IS NOT NULL AND ${this.jobs.attempts!} > 0 THEN ${this.jobs.attempts!} - 1 ELSE ${this.jobs.attempts!} END`, nextAttemptAt: args.nextAttemptAt, lastError: withoutNul(args.reason.slice(0, 512)), leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(where)
    return getAffectedRows(result) > 0 ? { applied: true } : { applied: false, reason: FENCED_OUT }
  }

  async markFailed(args: FailJobArgs): Promise<JobTransitionResult> {
    const fence = coveringFence(args.fence, "job", args.jobId)
    if (!fence) return { applied: false, reason: FENCED_OUT }
      const now = new Date()
       const token = uuidv7()
        const where = and(eq(this.jobs.id!, args.jobId), eq(this.jobs.leaseOwner!, fence.owner), eq(this.jobs.claimToken!, fence.token), eq(this.jobs.attempts!, args.attempt), isNotNull(this.jobs.startedAt!), eq(this.jobs.status!, "running"), gt(this.jobs.leaseExpiresAt!, d1CurrentEpochMilliseconds()))
       if (this.executionHistory === "required") return this.atomicTransition({ where, token, set: { status: args.status, lastError: withoutNul(args.error), completedAt: now, leaseOwner: null, leaseExpiresAt: null, claimToken: token }, status: args.status, attempt: args.attempt, workerId: fence.owner, error: args.error, jobId: args.jobId, now })
       const result = await this.db.update(this.jobsTable).set({ status: args.status, lastError: withoutNul(args.error), completedAt: now, leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(where)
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
            const historyValues = this.historyValues({ id: token, jobId: args.jobId, attempt: sql`${this.jobs.attempts}`, workerId: "cancellation", status: "cancelled", errorMessage: args.reason === undefined ? null : withoutNul(args.reason), startedAt: now, finishedAt: now })
            const result = await this.db.atomicJobTransition!({
              updateTable: this.jobsTable,
              updateSet: { status: "cancelled", completedAt: now, lastError: args.reason === undefined ? null : withoutNul(args.reason), leaseOwner: null, claimToken: token, leaseExpiresAt: null },
              updateWhere: and(...conditions),
              historyTable: this.executionsTable,
              historyValues,
              historyWhere: eq(this.jobs.claimToken!, token),
            })
           return result.applied ? { applied: true, transitionToken: token } : { applied: false, reason: "INVALID_STATE" }
         } catch (error) {
           return { applied: false, reason: "HISTORY_FAILED", historyError: historyFailure(error) }
         }
       }
       // Best effort: the fenced UPDATE decides first, so a lost race never leaves a history row for a state that did not
      // change. The cancelled row is terminal and immutable, so the attempt read after it is exact.
      const result = await this.db.update(this.jobsTable).set({ status: "cancelled", completedAt: now, lastError: args.reason === undefined ? null : withoutNul(args.reason), leaseOwner: null, claimToken: null, leaseExpiresAt: null }).where(and(...conditions))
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
      .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), startedAt: null, completedAt: null, resultPayload: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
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
     const rows = await this.db.select().from(this.jobsTable).where(and(...conditions)).orderBy(sql`${asc(this.jobs.priority!)}, ${asc(this.jobs.createdAt!)}`).limit(resolveNumberSetting("findPending limit", { default: DEFAULT_LIST_LIMIT, min: 1, max: 10_000 }, args.limit)).offset(0)
    return rows.map((row: unknown) => toStoredJob(row as Record<string, unknown>))
  }

  /**
   * Execution-history values keyed by the executions table's TypeScript
   * property keys (what Drizzle expects), never by physical column names.
   * Dates are encoded as epoch milliseconds unless the column encodes them.
   */
  private historyValues(values: Record<"id" | "jobId" | "attempt" | "workerId" | "status" | "errorMessage" | "startedAt" | "finishedAt", unknown>): Record<string, unknown> {
    const columns: Record<keyof typeof values, AnyColumn> = {
      id: this.execId, jobId: this.execJobId, attempt: this.execAttempt, workerId: this.execWorkerId,
      status: this.execStatus, errorMessage: this.execErrorMessage, startedAt: this.execStartedAt, finishedAt: this.execFinishedAt,
    }
    const result: Record<string, unknown> = {}
    for (const field of Object.keys(columns) as (keyof typeof values)[]) {
      const column = columns[field]
      result[d1ColumnKey(this.executionsTable, column, field)] = d1ColumnInputValue(column, values[field])
    }
    return result
  }

  private async recordExecution(jobId: string, status: string, attempt: number, workerId: string, error: string | undefined, now: Date): Promise<{ token: string; error?: string }> {
    const token = uuidv7()
    try {
      await this.db.insert(this.executionsTable).values(this.historyValues({ id: token, jobId, attempt, workerId, status, errorMessage: error == null ? null : withoutNul(error), startedAt: now, finishedAt: now }))
      return { token }
    } catch (historyError) {
      if (this.executionHistory === "required") return { token, error: historyFailure(historyError) }
      return { token }
    }
  }

  private async atomicTransition(args: { where: ReturnType<typeof and>; token: string; set: Record<string, unknown>; status: string; attempt: number; workerId: string; error?: string | undefined; jobId: string; now: Date }): Promise<JobTransitionResult> {
    try {
      const historyValues = this.historyValues({ id: args.token, jobId: args.jobId, attempt: args.attempt, workerId: args.workerId, status: args.status, errorMessage: args.error == null ? null : withoutNul(args.error), startedAt: args.now, finishedAt: args.now })
      const result = await this.db.atomicJobTransition!({ updateTable: this.jobsTable, updateSet: args.set, updateWhere: args.where, historyTable: this.executionsTable, historyValues, historyWhere: eq(this.jobs.claimToken!, args.token) })
      return result.applied ? { applied: true, transitionToken: args.token } : { applied: false, reason: FENCED_OUT }
    } catch (error) { return { applied: false, reason: "HISTORY_FAILED", historyError: historyFailure(error) } }
  }

  static { explainMissingDomain(this.prototype, "d1") }
}

export function createDrizzleJobStore(db: DrizzleSessionLike, config: DrizzleJobStoreConfig): DrizzleJobStore {
  return withSchemaGuard(new DrizzleJobStore(db, config), config.schemaGuard)
}
