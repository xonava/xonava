import type { Clock } from "../kernel/clock"
import type { JobClaimFairness } from "./fairClaim"
import type { IoContext } from "../operation/deadline"
import { ConfigurationError, TenantScopeViolationError } from "../domain/errors"
import type { FencedOutReason, FencingToken } from "../domain/fencing"
import { executionScopesEqual, validateExecutionScope, type ExecutionScope } from "../domain/executionScope"
import { assertIssuedDurableExecutionAuthority, encodeDurableExecutionAuthority, type DurableExecutionAuthorityV1, type ExecutionAuthorityContext } from "../security/durableExecutionAuthority"

export type JobStatus = "pending" | "running" | "succeeded" | "retrying" | "failed" | "dead_letter" | "cancelled"

export type PriorScheduleExecutionStatus = "queued" | "running" | "completed" | "failed" | "cancelled"

export type JobScope = "tenant" | "platform" | "system"
export type JobExecutionScope = Exclude<ExecutionScope, { kind: "application" }>

export interface Lease {
  owner: string
  /** Opaque value that fences stale workers from mutating this lease. */
  claimToken: string
  acquiredAt: Date
  expiresAt: Date
  durationMs: number
}

export interface NewJob {
  executionScope: JobExecutionScope
  jobType: string
  jobVersion: number
  payload: Record<string, unknown>
  runAt?: Date
  maxAttempts?: number
  idempotencyKey?: string
  correlationId?: string
  priority?: number
  metadata?: Record<string, unknown>
  /**
   * Serializes execution: at most one job per partition may run at a time.
   * Set to a schedule identity so queued schedule occurrences never overlap.
   */
  partitionKey?: string
  /**
   * The trace the job run continues. Stores default it to the trace of the operation that captured `authority`. Observational
   * only: it is not part of the idempotency fingerprint or of the authority.
   */
  traceContext?: import("../telemetry/tracing").TraceContext
}

/**
 * Value persisted in a job's max-attempts column when `NewJob.maxAttempts` is
 * omitted. Such a job has no per-job override: its attempt budget is the
 * JobDefinition's `maxAttempts`, resolved by the dispatcher (and the stored job
 * reports `maxAttempts: undefined`). It is the largest signed 32-bit integer,
 * so every store's `attempts < max_attempts` claim guard keeps working without
 * a schema change while the dispatcher enforces the definition's budget.
 */
export const JOB_MAX_ATTEMPTS_FROM_DEFINITION = 2_147_483_647

/** Durable max-attempts column value for a new job (see JOB_MAX_ATTEMPTS_FROM_DEFINITION). */
export function encodeStoredJobMaxAttempts(maxAttempts: number | undefined): number {
  return maxAttempts ?? JOB_MAX_ATTEMPTS_FROM_DEFINITION
}

/** Decodes a persisted max-attempts column: undefined means "use the job definition". */
export function decodeStoredJobMaxAttempts(value: unknown): number | undefined {
  const parsed = Number(value)
  return value === null || value === undefined || parsed === JOB_MAX_ATTEMPTS_FROM_DEFINITION ? undefined : parsed
}

export interface StoredJob {
  id: string
  jobType: string
  jobVersion: number
  /** Normalized persistence projection; executionScope remains authoritative. */
  tenantId: string | null
  executionScope: JobExecutionScope
  /** Normalized persistence projection; executionScope remains authoritative. */
  scope: JobScope
  payload: string
  status: JobStatus
  priority: number
  attemptsCompleted: number
  currentAttempt: number
  /** Per-job attempt budget; undefined when the job uses its definition's maxAttempts. */
  maxAttempts?: number | undefined
  runAt: Date
  nextAttemptAt: Date | null
  leaseOwner: string | null
  leaseExpiresAt: Date | null
  claimToken: string | null
  /** The fence of the live claim (resource `job:<id>`, the lease owner and claim token); null while no claim is held. Created by the store that granted the claim. */
  fence: FencingToken | null
  idempotencyKey: string | null
  fingerprint: string
  correlationId: string | null
  lastError: string | null
  resultPayload: string | null
  metadata: Record<string, unknown> | null
  /** Serialization partition; at most one job per non-null partition runs at a time. */
  partitionKey: string | null
  /** The W3C trace context captured at enqueue. Absent for a job enqueued untraced, or by a store without the column. */
  traceContext?: import("../telemetry/tracing").TraceContext | undefined
  /**
   * The execution authority captured when the job was enqueued (the only source of the identity a worker runs it as). Null or
   * absent for a row written before 0.4.3 or enqueued without one: such a job fails closed (see `DispatcherConfig.legacyAuthority`).
   */
  authority?: DurableExecutionAuthorityV1 | null | undefined
  createdAt: Date
  /**
   * When the current attempt began: set by `start`, never by `claimDue`. A running job without a `startedAt` is only a
   * reservation (see `reserved`).
   */
  startedAt: Date | null
  completedAt: Date | null
  /**
   * True on a job that `claimDue` reserved and `start` has not yet begun: it holds a lease but no attempt is counted
   * (`currentAttempt` is the number of attempts already started), and an expired reservation spends nothing. Absent or
   * false means the claim already counts its attempt (a store without `start`, or a started job).
   */
  reserved?: boolean
}

export type JobResult =
  | { success: true; data?: Record<string, unknown>; error?: never }
  | { success: false; data?: Record<string, unknown>; error?: JobError }

export type JobFailureKind = "retryable" | "permanent" | "cancelled"
export type JobError = Error & { readonly kind?: JobFailureKind }

export interface RetryPolicy {
  maxAttempts: number
  delayMs: number
  backoffMultiplier: number
  maxDelayMs?: number
}

export class RetryableJobError extends Error {
  readonly kind = "retryable" as const
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "RetryableJobError"
  }
}

export class PermanentJobError extends Error {
  readonly kind = "permanent" as const
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "PermanentJobError"
  }
}

export class JobScopeMismatchError extends PermanentJobError {
  readonly storedScope: ExecutionScope["kind"]
  readonly definitionScope: JobScope

  constructor(storedScope: ExecutionScope["kind"], definitionScope: JobScope) {
    super(`Job scope mismatch: stored job is ${storedScope}, definition requires ${definitionScope}`)
    this.name = "JobScopeMismatchError"
    this.storedScope = storedScope
    this.definitionScope = definitionScope
  }
}

export class CancelledJobError extends Error {
  readonly kind = "cancelled" as const
  constructor(message = "Job cancelled", options?: ErrorOptions) {
    super(message, options)
    this.name = "CancelledJobError"
  }
}

export class MalformedJobPayloadError extends PermanentJobError {
  constructor(message = "Job payload is malformed", options?: ErrorOptions) {
    super(message, options)
    this.name = "MalformedJobPayloadError"
  }
}

export class InvalidJobPayloadError extends PermanentJobError {
  constructor(message = "Job payload failed schema validation", options?: ErrorOptions) {
    super(message, options)
    this.name = "InvalidJobPayloadError"
  }
}

/**
 * Every argument object of an args-style port (the job store, the schedule store) carries an optional `io`: an expired
 * `io.deadline` or aborted `io.signal` fails the call before any I/O starts, and a store may forward `io.signal` to its driver.
 */
export interface IoArgs {
  readonly io?: IoContext
}

export interface ClaimDueJobsArgs extends IoArgs {
  /**
   * Claim only jobs that carry a stored execution authority. The dispatcher always sets it, so
   * jobs written before authority existed stay pending, untouched, until the operator backfills their authority or re-enqueues
   * them, instead of being claimed and dead-lettered. A store that cannot filter (no authority column) fails with a ConfigurationError.
   */
  requireAuthority?: boolean
  limit: number
  workerId: string
  leaseDurationMs: number
  requester: JobRequester
  now?: Date
  /**
   * Tenant fairness (opt-in): share the claim's slots across the tenants that have due work instead of taking the due jobs in `(priority, run_at, id)`
   * order, and optionally limit one tenant's running jobs. A `system` requester must set `reach: "all-tenants"`, because its fair claim takes the jobs of
   * every tenant, which its plain claim never does; any other requester stays inside its own scope. Omitted: the claim and its SQL are unchanged.
   */
  fairness?: JobClaimFairness
}

export interface RenewLeaseArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  /** Duration in milliseconds to extend the lease. The DB computes the absolute expiry. */
  extendByMs: number
}

export class CorruptJobMetadataError extends PermanentJobError {
  constructor(message = "Job metadata is malformed", options?: ErrorOptions) {
    super(message, options)
    this.name = "CorruptJobMetadataError"
  }
}

/** Begins the attempt of a reserved job: counts it and records the start, fenced on the reservation's token. */
export interface StartJobArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  /** Recorded as `startedAt`; the store's clock when omitted. */
  now?: Date
}

export interface JobStartResult {
  applied: boolean
  /** fenced-out: stale token, another owner's or resource's token, or an expired lease. INVALID_STATE: the job is not a pending reservation. */
  reason?: FencedOutReason | "INVALID_STATE"
  /** The started job: same claim token, `currentAttempt` incremented, `reserved` false. Present when applied. */
  job?: StoredJob
}

/** What a job store guarantees beyond the base port. */
export interface JobStoreCapabilities {
  /** `claimDue` only reserves; `start` counts the attempt. Always true: every store counts attempts at start. */
  readonly reserveStart: true
  /**
   * Every terminal transition (succeeded, failed, dead_letter, cancelled), including the dead-lettering of an exhausted
   * expired lease inside `claimDue`, commits its execution-history row in the same transaction or batch as the state
   * change. False: history is written after the transition and a failure to write it is reported, not rolled back.
   */
  readonly atomicTerminalHistory: boolean
  /**
   * `claimDue` implements `fairness`: it shares the slots across tenants and enforces `maxRunningPerTenant`. A store that does not declare it
   * cannot be used by a dispatcher that sets `fairness`, so a fair setting is never silently served as a plain claim.
   */
  readonly tenantFairness?: boolean
}

export interface CompleteJobArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  attempt: number
  result?: Record<string, unknown>
}

const MAX_JOB_JSON_DEPTH = 50
const MAX_JOB_JSON_TOTAL_KEYS = 10_000
const MAX_JOB_JSON_STRING_BYTES = 65_536
const MAX_JOB_JSON_SERIALIZED_BYTES = 1024 * 1024

export const MAX_DURABLE_JOB_TYPE_BYTES = 100
export const MAX_DURABLE_IDEMPOTENCY_KEY_BYTES = 255
export const MAX_DURABLE_CORRELATION_ID_BYTES = 100
export const MAX_DURABLE_SCOPE_BYTES = 10
export const MAX_DURABLE_WORKER_ID_BYTES = 100
export const MAX_DURABLE_PARTITION_KEY_BYTES = 255

/**
 * Bounds a durable identifier that maps to a DB column/index. Bounds are
 * measured in UTF-8 bytes (via TextEncoder) so multi-byte characters cannot
 * exceed the underlying column capacity.
 */
export function assertDurableIdentifier(value: string, label: string, maxBytes: number): void {
  if (typeof value !== "string") throw new TenantScopeViolationError(`${label} must be a string`)
  const bytes = new TextEncoder().encode(value).byteLength
  if (bytes > maxBytes) throw new TenantScopeViolationError(`${label} refused: it exceeds the maximum of ${maxBytes} bytes. Fix: shrink the value, and keep bulk data elsewhere.`)
}

/** Reject values that cannot be represented deterministically in durable JSON. */
export function assertDurableJob(job: NewJob, runAt: Date = job.runAt ?? new Date()): void {
  validateExecutionScope(job.executionScope)
  if (typeof job.jobType !== "string" || job.jobType.trim().length === 0) throw new TenantScopeViolationError("Job type must be non-empty")
  assertDurableIdentifier(job.jobType, "Job jobType", MAX_DURABLE_JOB_TYPE_BYTES)
  if (!Number.isSafeInteger(job.jobVersion) || job.jobVersion < 1) throw new TenantScopeViolationError("Job version must be a positive integer")
  if (!(runAt instanceof Date) || !Number.isFinite(runAt.getTime())) throw new TenantScopeViolationError("Job runAt must be a valid date")
  if (job.maxAttempts !== undefined && (!Number.isSafeInteger(job.maxAttempts) || job.maxAttempts < 1)) throw new TenantScopeViolationError("Job maxAttempts must be a positive integer")
  // The top value is how "use the definition's budget" is stored: accepting it would silently turn an explicit budget
  // into the definition's.
  if (job.maxAttempts !== undefined && job.maxAttempts >= JOB_MAX_ATTEMPTS_FROM_DEFINITION) throw new TenantScopeViolationError(`Job maxAttempts must be less than ${JOB_MAX_ATTEMPTS_FROM_DEFINITION}`)
  if (job.priority !== undefined && !Number.isSafeInteger(job.priority)) throw new TenantScopeViolationError("Job priority must be a safe integer")
  if (job.idempotencyKey !== undefined && (typeof job.idempotencyKey !== "string" || job.idempotencyKey.length === 0)) throw new TenantScopeViolationError("Job idempotencyKey must be non-empty")
  if (job.idempotencyKey !== undefined) assertDurableIdentifier(job.idempotencyKey, "Job idempotencyKey", MAX_DURABLE_IDEMPOTENCY_KEY_BYTES)
  if (job.correlationId !== undefined && (typeof job.correlationId !== "string" || job.correlationId.length === 0)) throw new TenantScopeViolationError("Job correlationId must be non-empty")
  if (job.correlationId !== undefined) assertDurableIdentifier(job.correlationId, "Job correlationId", MAX_DURABLE_CORRELATION_ID_BYTES)
  if (job.partitionKey !== undefined) {
    if (typeof job.partitionKey !== "string" || job.partitionKey.length === 0) throw new TenantScopeViolationError("Job partitionKey must be a non-empty string")
    assertDurableIdentifier(job.partitionKey, "Job partitionKey", MAX_DURABLE_PARTITION_KEY_BYTES)
  }
  const budget = { totalKeys: 0, totalBytes: 0 }
  assertJsonObject(job.payload, "Job payload", budget)
  if (job.metadata !== undefined) assertJsonObject(job.metadata, "Job metadata", budget)
}

interface JsonObjectBudget {
  totalKeys: number
  totalBytes: number
}

function assertJsonObject(value: unknown, label: string, budget: JsonObjectBudget): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TenantScopeViolationError(`${label} must be a JSON object`)
  const visited = new WeakSet<object>()
  const visit = (entry: unknown, depth: number): void => {
    if (depth > MAX_JOB_JSON_DEPTH) throw new TenantScopeViolationError(`${label} refused: it nests deeper than the maximum of ${MAX_JOB_JSON_DEPTH}. Fix: flatten the value.`)
    if (entry === undefined || typeof entry === "bigint" || typeof entry === "function" || typeof entry === "symbol" || (typeof entry === "number" && !Number.isFinite(entry))) throw new TenantScopeViolationError(`${label} refused: it contains a value that cannot be stored durably (undefined, bigint, function, symbol or a non-finite number). Fix: use plain JSON values only.`)
    if (entry === null) return
    if (typeof entry === "string") {
      const bytes = new TextEncoder().encode(entry).byteLength
      if (bytes > MAX_JOB_JSON_STRING_BYTES) throw new TenantScopeViolationError(`${label} refused: it contains a string longer than ${MAX_JOB_JSON_STRING_BYTES} bytes. Fix: store large text elsewhere and pass a reference.`)
      return
    }
    if (typeof entry === "number" || typeof entry === "boolean") return
    if (Array.isArray(entry)) {
      if (visited.has(entry)) throw new TenantScopeViolationError(`${label} refused: it contains a circular reference, which cannot be stored. Fix: break the cycle, or pass identifiers instead of linked objects.`)
      visited.add(entry)
      for (const item of entry) visit(item, depth + 1)
      visited.delete(entry)
      return
    }
    if (entry instanceof Date) throw new TenantScopeViolationError(`${label} refused: it contains a Date, and only plain JSON values are stored. Fix: pass the date as an ISO 8601 string.`)
    const prototype = Object.getPrototypeOf(entry) as object | null
    if (prototype !== Object.prototype && prototype !== null) throw new TenantScopeViolationError(`${label} refused: it contains a Map, Set, class instance or other non-plain object, and only plain JSON values are stored. Fix: convert it to plain objects and arrays.`)
    if (visited.has(entry)) throw new TenantScopeViolationError(`${label} refused: it contains a circular reference, which cannot be stored. Fix: break the cycle, or pass identifiers instead of linked objects.`)
    visited.add(entry)
    const record = entry as Record<string, unknown>
    const keys = Object.keys(record)
    budget.totalKeys += keys.length
    if (budget.totalKeys > MAX_JOB_JSON_TOTAL_KEYS) throw new TenantScopeViolationError(`${label} refused: it has more than ${MAX_JOB_JSON_TOTAL_KEYS} keys in total. Fix: reduce the number of keys.`)
    for (const key of keys) {
      const keyBytes = new TextEncoder().encode(key).byteLength
      if (keyBytes > MAX_JOB_JSON_STRING_BYTES) throw new TenantScopeViolationError(`${label} refused: it contains a key longer than ${MAX_JOB_JSON_STRING_BYTES} bytes. Fix: shorten the key.`)
      visit(record[key], depth + 1)
    }
    visited.delete(entry)
  }
  visit(value, 0)
  const serialized = JSON.stringify(value)
  if (serialized !== undefined) budget.totalBytes += new TextEncoder().encode(serialized).byteLength
  if (budget.totalBytes > MAX_JOB_JSON_SERIALIZED_BYTES) throw new TenantScopeViolationError(`${label} refused: payload and metadata together exceed ${MAX_JOB_JSON_SERIALIZED_BYTES} serialized bytes. Fix: shrink them, and keep bulk data elsewhere.`)
}

export interface JobTransitionResult {
  applied: boolean
  reason?: FencedOutReason | "INVALID_STATE" | "HISTORY_FAILED"
  /** Present when the transition was applied and can be used by post-transition hooks. */
  transitionToken?: string
  /** Set when required execution history could not be persisted. */
  historyError?: string
}

export type ScheduleScope = "tenant" | "platform" | "system"

export interface LocalDateTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dayOfWeek: number
}

export type CronDisambiguation = "skip" | "earlier" | "later" | "reject"

export interface CronTimezoneAdapter {
  toLocalDateTimeParts(utcDate: Date, timezone: string): LocalDateTime
  localToUtc(local: LocalDateTime, timezone: string, disambiguation?: CronDisambiguation): Date
}


export interface RetryJobArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  nextAttemptAt: Date
  error: string
  attempt: number
}

/** Hands a claimed job back without consuming an attempt (e.g. this worker lacks its definition). */
export interface ReleaseJobArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  /** Earliest time another worker may claim it. */
  nextAttemptAt: Date
  /** Stable reason recorded as the job's last error. */
  reason: string
}

export interface FailJobArgs extends IoArgs {
  jobId: string
  /** Proves ownership of the claim: the fence `claimDue` returned on the job. A stale, foreign or expired fence is not applied (`fenced-out`). */
  fence: FencingToken
  error: string
  status: "failed" | "dead_letter" | "cancelled"
  attempt: number
}

export interface OverlapPolicy {
  type: "allow" | "skip" | "queue"
}

export interface MisfirePolicy {
  type: "skip" | "fire_now" | "queue_all"
}

export interface ScheduleDefinition {
  id: string
  name: string
  jobType: string
  jobVersion: number
  tenantId: string | null
  payload: string
  cronExpression: string
  timezone: string
  enabled: boolean
  overlapPolicy: OverlapPolicy
  misfirePolicy: MisfirePolicy
  nextRunAt: Date | null
  lastRunAt: Date | null
  lastStatus: string | null
  createdAt: Date
  updatedAt: Date
  /** Authority captured when the schedule was created; see `ScheduleClaim.authority`. */
  authority?: DurableExecutionAuthorityV1 | null | undefined
}

export type JobRequester =
  | { scope: "system" }
  | { scope: "platform"; actorId: string; capabilities?: readonly JobEnqueueCapability[] }
  | { scope: "tenant"; tenantId: string; actorId: string }

export type JobEnqueueCapability = "enqueue:platform" | "enqueue:system"

export function assertJobScopeMatches(executionScope: ExecutionScope, definitionScope: JobScope): void {
  const actualScope = validateExecutionScope(executionScope).kind
  if (actualScope !== definitionScope) {
    throw new JobScopeMismatchError(actualScope, definitionScope)
  }
}

export interface GetJobByIdArgs extends IoArgs {
  id: string
  requester: JobRequester
}

export interface GetByCorrelationIdArgs extends IoArgs {
  correlationId: string
  requester: JobRequester
}

export interface GetLatestPriorScheduleExecutionArgs extends IoArgs {
  scheduleId: string
  beforeOccurrence: Date
  requester: JobRequester
}

/** Stable correlation id used by every occurrence of a schedule. */
export function scheduleCorrelationId(scheduleId: string): string {
  return `sched:${scheduleId}`
}

export interface GetByIdempotencyKeyArgs extends IoArgs {
  key: string
  requester: JobRequester
}

export interface CancelJobArgs extends IoArgs {
  jobId: string
  requester: JobRequester
  reason?: string
}

export interface FindPendingArgs extends IoArgs {
  requester: JobRequester
  jobType?: string
  limit?: number
}

/**
 * The text to store in a schedule's `authority` column when the schedule is created. Schedules are written by the host, so this is
 * the schedule create path's authority gate: the authority must be core-issued (from the creating operation's
 * `captureExecutionAuthority`), for the schedule's exact scope and `jobVersion`. Returns null when the schedule has none.
 */
export function encodeScheduleAuthority(authority: DurableExecutionAuthorityV1 | undefined, schedule: Pick<NewJob, "executionScope" | "jobVersion">): string | null {
  return encodeEnqueueAuthority(authority, schedule)
}

export interface EnqueueJobArgs extends IoArgs {
  requester: JobRequester
  job: NewJob
  /**
   * The authority the job runs under, captured from the enqueuing operation (`MutationOperationContext.captureExecutionAuthority`)
   * or derived from stored work (`deriveDurableExecutionAuthority`). Only an authority issued by core is accepted, and it must
   * be for the job's exact scope and `jobVersion`. Omitting it stores no authority: the job then fails closed when it runs.
   */
  authority?: DurableExecutionAuthorityV1
}

/**
 * The enqueue-time authority gate shared by every store: the authority must be core-issued (never caller data), for exactly the
 * job's scope and definition version. Returns the canonical JSON to persist, or null when the job carries none.
 */
export function encodeEnqueueAuthority(authority: DurableExecutionAuthorityV1 | undefined, job: Pick<NewJob, "executionScope" | "jobVersion">): string | null {
  if (authority === undefined) return null
  assertIssuedDurableExecutionAuthority(authority, "Job authority")
  if (!executionScopesEqual(authority.scope, job.executionScope)) {
    throw new TenantScopeViolationError("Job refused: its authority was issued for a different execution scope than the job, so it could run with the wrong privileges. Fix: enqueue the job with authority issued from the same scope", { authorityScope: authority.scope.kind, jobScope: job.executionScope.kind })
  }
  if (authority.definitionVersion !== job.jobVersion) {
    throw new ConfigurationError(`Job authority was issued for definition version ${authority.definitionVersion}, but the job is version ${job.jobVersion}. Fix: enqueue the job with authority issued for the same definition version.`)
  }
  return encodeDurableExecutionAuthority(authority)
}

export function assertJobRequesterCanEnqueue(requester: JobRequester, jobTenantId: string | null | undefined): void {
  if (requester.scope === "tenant" && requester.tenantId !== (jobTenantId ?? null)) {
    throw new TenantScopeViolationError("Enqueue refused: a tenant requester may only enqueue jobs for its own tenant. Fix: enqueue with a requester of the target tenant, or from a platform operation with the enqueue capability", {
      requesterTenantId: requester.tenantId,
      jobTenantId: jobTenantId ?? null,
    })
  }
}

export interface JobStore {
  /**
   * When idempotencyKey is supplied, enqueue must atomically return the
   * existing job for the same scope and key instead of creating a duplicate.
   */
  enqueue(args: EnqueueJobArgs): Promise<StoredJob>
  getById(args: GetJobByIdArgs): Promise<StoredJob | null>
  getByCorrelationId(args: GetByCorrelationIdArgs): Promise<StoredJob[]>
  /**
   * Returns the single most recent job of the schedule correlation that ran
   * strictly before the given occurrence. This is a dedicated primitive so
   * overlap decisions never depend on a bounded top-N correlation list.
   */
  getLatestPriorScheduleExecution(args: GetLatestPriorScheduleExecutionArgs): Promise<StoredJob | null>
  getByIdempotencyKey(args: GetByIdempotencyKeyArgs): Promise<StoredJob | null>
  /** Every returned running job must carry a fresh, opaque claimToken. */
  claimDue(args: ClaimDueJobsArgs): Promise<StoredJob[]>
  /**
   * Begins the attempt of a job `claimDue` returned with `reserved: true`. Fenced on worker, token and a live
   * lease: it increments the attempt counter once and stamps `startedAt` (`reserved` becomes false). A stale token, a
   * lapsed lease or a job that is already started is not applied. A reservation whose lease lapses before `start` is
   * claimable again with its attempt counter unchanged. Attempts are always counted here, never at claim.
   */
  start(args: StartJobArgs): Promise<JobStartResult>
  /** What this store guarantees (attempts are counted at start; whether terminal history is atomic). */
  readonly capabilities: JobStoreCapabilities
  renewLease(args: RenewLeaseArgs): Promise<boolean>
  markSucceeded(args: CompleteJobArgs): Promise<JobTransitionResult>
  markRetrying(args: RetryJobArgs): Promise<JobTransitionResult>
  markFailed(args: FailJobArgs): Promise<JobTransitionResult>
  /**
   * Optional: release a live claim without consuming an attempt. The attempt
   * counted for this claim (when it was started; a reservation has none) is given back, the lease is cleared, and the
   * job is claimable again at `nextAttemptAt`. Fenced on worker, token, and lease.
   */
  release?(args: ReleaseJobArgs): Promise<JobTransitionResult>
  cancel(args: CancelJobArgs): Promise<JobTransitionResult>
  findPending(args: FindPendingArgs): Promise<StoredJob[]>
  /**
   * Optional: how many claimable-in-principle jobs (pending or retrying) have no stored execution authority. The dispatcher
   * warns when it is positive, at its first tick and then every `authorityGapCheckIntervalMs`. A store may stop counting at a
   * bound (the built-in stores stop at 1000): read any positive value as "some are waiting", not as the exact number.
   */
  countWithoutAuthority?(args: { requester: JobRequester; reach?: "all-tenants" } & IoArgs): Promise<number>
  /**
   * Optional. The jobs due at `now` that wait to be claimed, counted up to `limit`, and when the longest waiting of them
   * became due. Read by `collectQueueMetrics`; it claims nothing.
   */
  queueStats?(args: { requester: JobRequester; reach?: "all-tenants"; limit: number; now?: Date } & IoArgs): Promise<import("../telemetry/queueMetrics").QueueStats>
}

export class JobIdempotencyConflictError extends Error {
  readonly code = "JOB_IDEMPOTENCY_CONFLICT" as const
  constructor(public readonly scope: string, public readonly key: string) {
    super(`Job idempotency key already exists with a different fingerprint: ${scope}/${key}`)
    this.name = "JobIdempotencyConflictError"
  }
}

export function assertJobScopeCanEnqueue(scope: JobScope, jobTenantId: string | null | undefined): void {
  const hasTenant = jobTenantId !== null && jobTenantId !== undefined
  if ((scope === "tenant") !== hasTenant) {
    throw new TenantScopeViolationError("Tenant jobs require a tenant id and platform/system jobs must not have one", {
      scope,
      jobTenantId: jobTenantId ?? null,
    })
  }
}

export function requesterJobScope(requester: JobRequester): JobScope {
  return requester.scope
}

/**
 * Largest delay a host timer accepts. Larger values overflow the signed 32-bit
 * timer field and fire after ~1ms in Node and browsers, so every duration that
 * is fed to setTimeout must be validated against this ceiling.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Throws ConfigurationError when a timer duration exceeds MAX_TIMER_DELAY_MS. */
export function assertTimerDelayWithinLimit(name: string, ms: number): void {
  if (ms > MAX_TIMER_DELAY_MS) throw new ConfigurationError(`${name} must not exceed ${MAX_TIMER_DELAY_MS}ms (got ${ms}ms).`)
}

/** Job execution clock: the canonical core Clock plus sleep and optional timers. */
export interface ExecutionClock extends Clock {
  now(): Date
  /** Resolves after `ms`. Implementations should cancel the wait (and resolve) when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  setTimeout?(callback: () => void, ms: number): unknown
  clearTimeout?(handle: unknown): void
}

/**
 * Framework-owned external effect API. External calls that produce durable
 * side effects must go through this interface, which enforces the current
 * claim token/fence and an idempotency key. This makes the safe
 * path unavoidable rather than documentation-only.
 */
export interface FencedExternalEffect {
  /** Executes an external effect under the current claim token fence. */
  execute<T>(args: {
    effectName: string
    idempotencyKey: string
    fn: () => Promise<T>
  }): Promise<T>
}

export interface JobExecutionContext {
  executionId: string
  jobId: string
  jobType: string
  jobVersion: number
  attempt: number
  tenantId: string | null
  executionScope: JobExecutionScope
  /**
   * The authority this run executes under, derived only from the job's stored authority (or, for a row without one, the
   * explicit deprecated `legacyAuthority` opt-in). There is no ambient identity.
   */
  authority: ExecutionAuthorityContext
  correlationId: string
  /** The context of this run's span when tracing is configured: pass it to `createOperationContext` as `traceParent`, or to a new job. */
  traceContext?: import("../telemetry/tracing").TraceContext
  startedAt: Date
  deadline?: number
  signal?: AbortSignal
  telemetry?: import("../telemetry/telemetry").TelemetryPort
  metadata: Record<string, unknown>
  clock?: ExecutionClock
  /** Framework-owned fence for external effects that produce durable side effects. */
  fencedEffect: FencedExternalEffect
  /** Token for an already-applied transition; this is not a running lease. */
  transitionToken?: string
}

/** Explicit requester-to-target matrix. Platform callers cannot create system work by default. */
export function assertRequesterCanEnqueueScope(requester: JobRequester, targetScope: JobScope, jobTenantId: string | null | undefined): void {
  assertJobRequesterCanEnqueue(requester, jobTenantId)
  const allowed = requester.scope === "system"
    ? true
    : requester.scope === "tenant"
      ? targetScope === "tenant"
      : targetScope === "platform" || requester.capabilities?.includes("enqueue:system") === true
  if (!allowed) {
    throw new TenantScopeViolationError(`Enqueue refused: a ${requester.scope} requester cannot enqueue ${targetScope} jobs. Fix: enqueue from a requester whose scope matches, or one holding the enqueue:system capability.`, {
      requesterScope: requester.scope,
      targetScope,
      capability: "enqueue:system",
    })
  }
  if (requester.scope === "tenant" && targetScope !== "tenant") {
    throw new TenantScopeViolationError("Enqueue refused: a tenant requester may only enqueue tenant jobs. Fix: enqueue a tenant-scoped job, or use a platform requester", { targetScope })
  }
}

export interface JobDefinition<TPayload = Record<string, unknown>> {
  type: string
  version: number
  scope: JobScope
  maxAttempts: number
  retryDelayMs: number
  retryBackoffMultiplier: number
  timeoutMs?: number
  decodePayload(input: unknown): TPayload
  execute(args: JobExecution<TPayload>): Promise<JobResult>
  onRetry?(args: JobExecution<TPayload>, error: Error): Promise<void>
  onMaxRetriesExceeded?(args: JobExecution<TPayload>, error: Error): Promise<void>
}

export type JobExecution<TPayload = Record<string, unknown>> = JobExecutionContext & {
  payload: TPayload
}

export interface ScheduleOccurrence {
  scheduleId: string
  jobType: string
  jobVersion: number
  tenantId: string | null
  payload: string
  correlationId: string
  scheduledAt: Date
}

export interface ScheduleClaim {
  scheduleId: string
  executionScope: JobExecutionScope
  /** Normalized persistence projection; executionScope remains authoritative. */
  scope: ScheduleScope
  jobType: string
  jobVersion: number
  /** Normalized persistence projection; executionScope remains authoritative. */
  tenantId: string | null
  payload: string
  cronExpression: string
  timezone: string
  overlapPolicy: OverlapPolicy
  misfirePolicy: MisfirePolicy
  nextRunAt: Date
  lastRunAt: Date | null
  lastStatus: string | null
  /**
   * Failures recorded in a row since the schedule last advanced without failing (the persisted `failure_count`). The
   * dispatcher sizes the failure backoff from it; it is a non-negative integer no larger than MAX_SCHEDULE_FAILURE_COUNT.
   */
  consecutiveFailures: number
  /**
   * The authority captured when the schedule was created. Each occurrence job runs under an authority derived from it (same
   * identity, scope and basis; causation: this schedule). Null or absent for a schedule created before 0.4.3: its occurrence
   * jobs carry no authority and fail closed when they run (see `DispatcherConfig.legacyAuthority`).
   */
  authority?: DurableExecutionAuthorityV1 | null | undefined
  lifecycle?: import("./scheduleLifecycle").ScheduleLifecycle
}

/**
 * Why a store quarantined a schedule row. A code, never row content: `invalid_scope` means the row's `scope`, `tenant_id` or
 * `scope_key` do not decode to an execution scope (a missing or unknown scope, a tenant schedule without a tenant, a platform or
 * system schedule that carries one).
 */
export type ScheduleQuarantineReason = "invalid_scope"

export const SCHEDULE_QUARANTINE_REASONS: readonly ScheduleQuarantineReason[] = Object.freeze(["invalid_scope"])

/** A schedule a store set aside during a claim because its row cannot be turned into a claim. */
export interface ScheduleQuarantine {
  readonly scheduleId: string
  readonly reason: ScheduleQuarantineReason
}

export interface ClaimDueSchedulesArgs extends IoArgs {
  workerId: string
  limit: number
  now?: Date
  leaseDurationMs: number
  /**
   * Called once for each due schedule the store quarantined instead of claiming (see `ScheduleQuarantineAdmin`). A store that
   * quarantines marks the row, releases its lease and returns the rest of the batch; without a callback the quarantine is silent.
   * The callback is observational: an error it throws never fails the claim.
   */
  onQuarantined?: (quarantine: ScheduleQuarantine) => void
}

export interface AdvanceScheduleArgs extends IoArgs {
  scheduleId: string
  /** The fence `claimDueSchedules` returned on the claim. */
  fence: FencingToken
  nextRunAt: Date | null
  lastRunAt: Date
  lastStatus: string
  lastError?: string
  /**
   * Occurrences consumed by this advance; stores subtract it from
   * remainingOccurrences (never below zero). When omitted, a `fired` advance
   * consumes one occurrence and any other status consumes none.
   */
  occurrencesFired?: number
  /**
   * With lastStatus `failed`: the schedule keeps nextRunAt (the occurrence
   * that failed) but must not be claimed again before this instant, so a
   * persistently failing schedule backs off instead of starving others.
   */
  retryAt?: Date
}

/**
 * Upper bound of a schedule's consecutive-failure counter (the largest 32-bit signed integer, so the counter fits an
 * `integer` / `INT` column on every database). Stores keep it there instead of overflowing.
 *
 * Counter semantics of `advanceSchedule`, in the same fenced write: lastStatus `failed` increments the counter (clamped
 * at this bound); every other status resets it to 0. `releaseSchedule`, a lease renewal and a lost lease leave it
 * unchanged.
 */
export const MAX_SCHEDULE_FAILURE_COUNT = 2_147_483_647

/** remainingOccurrences decrement for an advance (see AdvanceScheduleArgs.occurrencesFired). */
export function scheduleOccurrencesConsumed(args: Pick<AdvanceScheduleArgs, "lastStatus" | "occurrencesFired">): number {
  if (args.occurrencesFired !== undefined) {
    if (!Number.isSafeInteger(args.occurrencesFired) || args.occurrencesFired < 0) throw new ConfigurationError("occurrencesFired must be a non-negative integer")
    return args.occurrencesFired
  }
  return args.lastStatus === "fired" ? 1 : 0
}

export interface ReleaseScheduleArgs extends IoArgs {
  scheduleId: string
  /** The fence `claimDueSchedules` returned on the claim. */
  fence: FencingToken
}

export function requesterTenantId(requester: JobRequester): string | null {
  if (requester.scope === "tenant") return requester.tenantId
  return null
}

export function isSystemOrPlatform(requester: JobRequester): boolean {
  return requester.scope === "system" || requester.scope === "platform"
}

export function requesterToActorId(requester: JobRequester): string {
  switch (requester.scope) {
    case "system": return "system"
    case "platform": return requester.actorId
    case "tenant": return requester.actorId
  }
}
