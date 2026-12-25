import { METRIC_LABELS, METRIC_NAMES, recordMetric, startTimer, type MetricsPort } from "../telemetry/metrics"
import { guardStop } from "../operation/ioGuard"
import { JOB_STORE_IO } from "../operation/ioPorts"
import { JobDefinitionUnavailableError, type JobRegistry } from "./jobRegistry"
import { shouldRetry, computeNextAttemptAt, validateRetryPolicy } from "./retryPolicy"
import type {
  CompleteJobArgs,
  ExecutionClock,
  JobDefinition,
  JobError,
  JobFailureKind,
  JobRequester,
  JobResult,
  JobStore,
  RetryJobArgs,
  RetryPolicy,
  StoredJob,
} from "./types"
import { InvalidJobPayloadError, MalformedJobPayloadError } from "./types"
import { assertJobScopeMatches, assertTimerDelayWithinLimit } from "./types"
import { abortableSleep } from "./abortableSleep"
import { DEFAULT_RELEASE_GRACE_MS, validateReleaseOptions, settledWithin, reportUnsettled, JobCapacityError } from "./release"
import { BEST_EFFORT_WAIT_MS, waitForBestEffort } from "../resilience/bestEffort"
import { DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS, assertAuthorityGapCheckInterval, authorityGapCheckDue } from "./authorityGapCheck"
import { createExecutionContext } from "./executionContext"
import { validateJobClaimFairness, type JobClaimFairness } from "./fairClaim"
import { ConfigurationError } from "../domain/errors"
import type { FencingToken } from "../domain/fencing"
import { DurableExecutionAuthorityError, requiresExecutionAuthorityRevalidation, resolveRunAuthority, revalidateStoredExecutionAuthority, type ExecutionAuthorityContext, type ExecutionAuthorityRevalidator, type ExecutionAuthorityWork } from "../security/durableExecutionAuthority"
import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanError, endSpanFailed, endSpanOk, startSpan, injectTraceContext, parseTraceContext, type TraceContext, type TracingPort } from "../telemetry/tracing"
import { createTelemetryLogger, type TelemetryLogger, type TelemetryPort } from "../telemetry/telemetry"

export const MAX_STORED_JOB_PAYLOAD_BYTES = 1024 * 1024

/**
 * Upper bound, in UTF-8 bytes, of the failure text handed to a store as a job's last error. Handler error messages
 * are unbounded (an HTTP body, a stack), and a store rejecting an over-long value (MySQL TEXT holds 65,535 bytes)
 * would leave the failed job running until its lease lapses and then re-run its handler without any backoff.
 */
export const MAX_JOB_ERROR_BYTES = 16 * 1024
const JOB_ERROR_TRUNCATION_MARKER = "... [truncated]"

/** Cuts `message` to at most MAX_JOB_ERROR_BYTES UTF-8 bytes (marker included) without splitting a character. */
export function boundJobErrorMessage(message: string): string {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(message)
  if (bytes.byteLength <= MAX_JOB_ERROR_BYTES) return message
  let cut = MAX_JOB_ERROR_BYTES - encoder.encode(JOB_ERROR_TRUNCATION_MARKER).byteLength
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--
  return `${new TextDecoder().decode(bytes.subarray(0, cut))}${JOB_ERROR_TRUNCATION_MARKER}`
}

/**
 * How long a job that no registered definition can run is handed back for
 * another worker (rolling deploys) before it is dead-lettered with
 * UNKNOWN_JOB_DEFINITION. Measured from the job's first consecutive deferral
 * (see unrunnableSince), never from when it became due.
 */
export const DEFAULT_UNKNOWN_DEFINITION_MAX_DEFERRAL_MS = 24 * 60 * 60 * 1000

export interface DispatchResult {
  claimed: number
  succeeded: number
  failed: number
  retried: number
  deadLettered: number
  leaseLost: number
  stalled: number
  /** Claims handed back at shutdown, without consuming an attempt. Present only when `releaseSignal` is configured. */
  released?: number
  /** Jobs whose handler was still running after the shutdown deadline and grace: claim kept until its lease lapses. Present only when `releaseSignal` is configured. */
  unsettled?: number
  errors: DispatchError[]
}

export interface DispatchError {
  jobId: string
  jobType: string
  error: string
  action: "retry" | "failed" | "dead_letter" | "lease_lost" | "stalled" | "store_contract_violation"
}

export type DispatcherClock = ExecutionClock

type DispatcherLogger = TelemetryLogger

export interface DispatcherConfig {
  store: JobStore
  registry: JobRegistry
  /** Runs each job handler inside a labelled scope, for an observer such as the query monitor. */
  runWithin?: import("./runWithin").RunWithin
  workerId: string
  leaseDurationMs: number
  claimLimit: number
  requester: JobRequester
  clock?: DispatcherClock
  telemetry?: TelemetryPort
  /** Optional tracing: a `xonava.job.claim` span per tick and a `xonava.job.run` span per claimed job. */
  tracing?: TracingPort
  /** Optional metrics: run duration, attempts and time waited from due to claim, per job type and outcome. */
  metrics?: MetricsPort
  timeoutPolicy?: JobTimeoutPolicy
  idGenerator?: () => string
  /** See DEFAULT_UNKNOWN_DEFINITION_MAX_DEFERRAL_MS. */
  unknownDefinitionMaxDeferralMs?: number
  /**
   * Rechecks a job's stored authority before its handler runs when the authority's policy is `revalidate-on-run`. A job that
   * requires revalidation with no revalidator configured is dead-lettered (AUTHORITY_REVALIDATOR_MISSING), never run.
   */
  authorityRevalidator?: ExecutionAuthorityRevalidator
  /**
   * The dispatcher's stop signal. Once aborted, a tick claims nothing, and a claimed job that has not started yet is left
   * to its lease: every store call that precedes the handler (claim, count, re-fence, start) fails before its I/O. A job
   * whose handler is already running still records its outcome, so completed work is never lost to a shutdown.
   */
  signal?: AbortSignal
  /**
   * The shutdown deadline (docs/spec/execution.md, "Shutdown"). With it, `signal` only stops new work: a claimed job that has
   * not started is released at once, and a running one goes on until this signal aborts. It then has its `signal` aborted, gets
   * `releaseGraceMs` to stop, and its claim is released without consuming an attempt. A handler that still returns success
   * inside the grace is recorded as succeeded. The store needs `release`; without it the lease lapses as before.
   */
  releaseSignal?: AbortSignal
  /** See `releaseSignal`. Default DEFAULT_RELEASE_GRACE_MS. */
  releaseGraceMs?: number
  /**
   * Also release the claim of a handler still running after the grace (default false: it keeps its claim until the lease
   * lapses). Another process then starts the job while the old handler runs: only for handlers that are idempotent and
   * safe to overlap, and it breaks the one-at-a-time order of a partition key.
   */
  releaseUnsettled?: boolean
  /**
   * Claimed jobs run at once within one tick (1 to `claimLimit`, default 1: one after another). A claimed job's lease is
   * re-fenced just before it starts, so keep `claimLimit` no larger than `concurrency` times what the lease can wait.
   */
  concurrency?: number
  /**
   * Tenant fairness (opt-in, default off: claims are taken in `(priority, run_at, id)` order). Each tick shares its `claimLimit` slots across the
   * tenants that have due work, and `maxRunningPerTenant` limits one tenant's running jobs. A `system` requester must set
   * `reach: "all-tenants"`, which takes the jobs of every tenant. See `docs/spec/execution.md`, "Tenant fairness". The store must implement fair claims, or the tick fails with a ConfigurationError.
   */
  fairness?: JobClaimFairness
  /**
   * How often the dispatcher checks for jobs waiting without a stored execution authority: on a worker's first tick, then
   * at most once per interval (default `DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS`, 5 minutes). `0` checks on every tick. The
   * check is a bounded existence probe, so its cost does not grow with the backlog.
   */
  authorityGapCheckIntervalMs?: number
}

export interface JobTimeoutPolicy {
  mode: "cooperative"
  timeoutMs?: number
  cancellationGraceMs: number
}

const systemClock: DispatcherClock = {
  now: () => new Date(),
  sleep: (ms, signal) => abortableSleep(ms, signal),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function decodeJobPayload<TPayload = Record<string, unknown>>(payload: string, decode: (input: unknown) => TPayload = (input) => input as TPayload): TPayload {
  if (typeof payload !== "string" || new TextEncoder().encode(payload).byteLength > MAX_STORED_JOB_PAYLOAD_BYTES) {
    throw new MalformedJobPayloadError(`Job payload exceeds the maximum of ${MAX_STORED_JOB_PAYLOAD_BYTES} bytes`)
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(payload)
  } catch (error) {
    throw new MalformedJobPayloadError("Job payload is not valid JSON", { cause: error })
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new MalformedJobPayloadError("Job payload must be a JSON object")
  }
  try {
    return decode(decoded)
  } catch (error) {
    if (error instanceof InvalidJobPayloadError) throw error
    throw new InvalidJobPayloadError(error instanceof Error ? error.message : "Job payload failed schema validation", { cause: error })
  }
}

type OutcomeKind = "succeeded" | "retried" | "failed" | "dead_letter" | "lease_lost" | "stalled" | "released" | "unsettled"
type JobOutcome = { kind: OutcomeKind; error?: string; contractViolation?: true; /** The attempt `start` counted, on a success. */ attempt?: number }
type FailureKind = JobFailureKind

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function classifyFailure(error: unknown): FailureKind {
  if (error && typeof error === "object" && "kind" in error) {
    const kind = (error as { kind?: unknown }).kind
    if (kind === "permanent" || kind === "cancelled" || kind === "retryable") return kind
  }
  return "retryable"
}

function resultError(result: JobResult): JobError | string {
  if (result.error) return result.error
  const message = result.data?.errorMessage
  return typeof message === "string" ? message : "Job returned unsuccessful result"
}

async function waitForExecutionSettlement(executionPromise: Promise<JobResult>, maxWaitMs: number, clock: DispatcherClock): Promise<boolean> {
  let timeoutId: unknown
  const settlement = executionPromise.then(() => true, () => true)
  const timeout = new Promise<boolean>((resolve) => {
    const callback = () => resolve(false)
    timeoutId = clock.setTimeout?.(callback, Math.max(1, maxWaitMs))
    if (timeoutId === undefined) timeoutId = setTimeout(callback, Math.max(1, maxWaitMs))
  })
  const settled = await Promise.race([settlement, timeout])
  if (timeoutId !== undefined) {
    if (clock.clearTimeout) clock.clearTimeout(timeoutId)
    else clearTimeout(timeoutId as ReturnType<typeof setTimeout>)
  }
  return settled
}

async function renewWithDeadline(operation: Promise<boolean>, leaseDurationMs: number, clock: DispatcherClock): Promise<boolean> {
  let timeoutId: unknown
  const timeout = new Promise<never>((_resolve, reject) => {
    const callback = () => reject(new Error("Job lease renewal timed out"))
    timeoutId = clock.setTimeout?.(callback, Math.max(1, Math.floor(leaseDurationMs / 2)))
    if (timeoutId === undefined) timeoutId = setTimeout(callback, Math.max(1, Math.floor(leaseDurationMs / 2)))
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timeoutId !== undefined) {
      if (clock.clearTimeout) clock.clearTimeout(timeoutId)
      else clearTimeout(timeoutId as ReturnType<typeof setTimeout>)
    }
  }
}

/** Runs the authority revalidation with an abort signal and a deadline of half the lease. Exceeding it is "unavailable", not a denial. */
async function revalidateWithDeadline(authority: ExecutionAuthorityContext, work: ExecutionAuthorityWork, revalidator: ExecutionAuthorityRevalidator | undefined, leaseDurationMs: number, clock: DispatcherClock): Promise<void> {
  // Nothing to ask: no timer either.
  if (!requiresExecutionAuthorityRevalidation(authority)) return
  const controller = new AbortController()
  let timeoutId: unknown
  const timeout = new Promise<never>((_resolve, reject) => {
    const callback = () => {
      const error = new DurableExecutionAuthorityError("AUTHORITY_REVALIDATION_UNAVAILABLE", "revalidation did not answer in time, so nothing is known about the authority and the work is retried. Fix: make the authorityRevalidator answer faster, or raise its deadline")
      controller.abort(error)
      reject(error)
    }
    timeoutId = clock.setTimeout?.(callback, Math.max(1, Math.floor(leaseDurationMs / 2)))
    if (timeoutId === undefined) timeoutId = setTimeout(callback, Math.max(1, Math.floor(leaseDurationMs / 2)))
  })
  const operation = revalidateStoredExecutionAuthority(authority, work, revalidator, controller.signal)
  // The race settles on the deadline; a late rejection from the abandoned call must not surface as unhandled.
  operation.catch(() => undefined)
  try {
    await Promise.race([operation, timeout])
  } finally {
    if (timeoutId !== undefined) {
      if (clock.clearTimeout) clock.clearTimeout(timeoutId)
      else clearTimeout(timeoutId as ReturnType<typeof setTimeout>)
    }
  }
}

async function markFailedState(args: Parameters<JobStore["markFailed"]>[0], store: JobStore): Promise<{ applied: boolean; error?: string }> {
  try {
    const status = await store.markFailed({ ...args, error: boundJobErrorMessage(args.error) })
    return status.applied ? status : { applied: false, error: status.reason === "HISTORY_FAILED" ? status.historyError ?? "Required execution history could not be persisted" : "Job lease was lost" }
  } catch (error) {
    return { applied: false, error: errorMessage(error) }
  }
}

export async function dispatchDueJobs(config: DispatcherConfig): Promise<DispatchResult> {
  validateDispatcherConfig(config)
  const clock = config.clock ?? systemClock
  const result: DispatchResult = { claimed: 0, succeeded: 0, failed: 0, retried: 0, deadLettered: 0, leaseLost: 0, stalled: 0, errors: [] }
  const log = createTelemetryLogger(config.telemetry, "execution.dispatch", () => clock.now())
  // Jobs that have no stored authority are never claimed: they wait, untouched, instead of being dead-lettered, and are
  // counted and reported below. (A job that reaches the worker without authority anyway still fails closed with AUTHORITY_MISSING.)
  if (config.releaseSignal !== undefined) Object.assign(result, { released: 0, unsettled: 0 })
  if (config.signal?.aborted || config.releaseSignal?.aborted) return result
  const gated = stopGatedStore(config, clock)
  const claimSpan = startSpan(config.tracing, SPAN_NAMES.jobClaim, { kind: "internal" })
  let jobs: Awaited<ReturnType<JobStore["claimDue"]>>
  try {
    jobs = await gated.claimDue({
      requireAuthority: true,
      limit: config.claimLimit,
      workerId: config.workerId,
      leaseDurationMs: config.leaseDurationMs,
      requester: config.requester,
      now: clock.now(),
      ...(config.fairness === undefined ? {} : { fairness: config.fairness }),
    })
  } catch (error) {
    endSpanError(claimSpan, error)
    throw error
  }
  endSpanOk(claimSpan)
  result.claimed = jobs.length
  const claimedAt = config.metrics === undefined ? undefined : clock.now().getTime()
  if (typeof gated.countWithoutAuthority === "function" && authorityGapCheckDue(config.store, config.workerId, clock.now(), config.authorityGapCheckIntervalMs)) {
    // A failed count is reported, not read as "nothing is waiting".
    // Nor does it hold the claimed jobs back for longer than their leases allow.
    const waiting = await waitForBestEffort(gated.countWithoutAuthority({ requester: config.requester, ...(config.fairness?.reach === undefined ? {} : { reach: config.fairness.reach }) }), Math.min(BEST_EFFORT_WAIT_MS, config.leaseDurationMs / 3)).catch((error: unknown) => {
      log.warn("Could not count jobs waiting without execution authority", { workerId: config.workerId, error: errorMessage(error) })
      return 0
    })
    if (waiting > 0) log.warn("Jobs without execution authority are waiting: they are never claimed until their authority is backfilled or they are re-enqueued from a trusted operation", { workerId: config.workerId, waiting })
  }
  log.info("Dispatch claimed jobs", { workerId: config.workerId, claimed: jobs.length, claimLimit: config.claimLimit })
  if (jobs.length === 0) log.debug?.("No jobs to dispatch", { workerId: config.workerId })

  let nextJob = 0
  const worker = async (): Promise<void> => {
    while (nextJob < jobs.length) {
      const job = jobs[nextJob++]!
      // One job's failure outside executeJob's own error paths (a throwing idGenerator or clock, a context that cannot be
      // built) must stay with that job: rejecting here would strand the other claimed jobs until their leases lapse.
      const enqueuedIn = parseTraceContext(job.traceContext)
      const runSpan = startSpan(config.tracing, SPAN_NAMES.jobRun, { kind: "consumer", ...(enqueuedIn !== undefined ? { parent: enqueuedIn } : {}), attributes: { [SPAN_ATTRIBUTES.jobType]: String(job.jobType), [SPAN_ATTRIBUTES.jobVersion]: job.jobVersion } })
      const runTrace = config.tracing === undefined ? undefined : injectTraceContext(config.tracing, runSpan)
      const elapsed = config.metrics === undefined ? undefined : startTimer()
      const outcome = await executeJob({ ...config, job, log, clock, ...(runTrace !== undefined ? { runTrace } : {}) }).catch(async (error: unknown): Promise<JobOutcome> => {
        endSpanError(runSpan, error)
        log.error("Job execution setup failed", { jobId: job.id, jobType: job.jobType, error: errorMessage(error) })
        return handBack({ ...config, job, log, clock }, `Job execution failed before the handler ran: ${errorMessage(error)}`, "Job released: setup failed")
      })
      if (elapsed !== undefined) recordJobMetrics(config.metrics, job, outcome.kind, elapsed(), claimedAt!)
      if (outcome.kind === "succeeded" || outcome.kind === "released") endSpanOk(runSpan)
      else endSpanFailed(runSpan, { code: `JOB_${outcome.kind.toUpperCase()}`, className: "JobOutcome" })
      if (outcome.kind === "succeeded") result.succeeded++
      else if (outcome.kind === "failed") result.failed++
      else if (outcome.kind === "retried") result.retried++
      else if (outcome.kind === "dead_letter") result.deadLettered++
      else if (outcome.kind === "stalled") result.stalled++
      else if (outcome.kind === "released") result.released = (result.released ?? 0) + 1
      else if (outcome.kind === "unsettled") result.unsettled = (result.unsettled ?? 0) + 1
      else result.leaseLost++
      if (outcome.error) {
        const action = outcome.contractViolation === true ? "store_contract_violation" : outcome.kind === "dead_letter" ? "dead_letter" : outcome.kind === "lease_lost" ? "lease_lost" : outcome.kind === "stalled" ? "stalled" : outcome.kind === "retried" ? "retry" : "failed"
        result.errors.push({ jobId: job.id, jobType: job.jobType, error: outcome.error, action })
      }
      // P2-04 observability: structured per-job outcome logging
      if (outcome.kind === "succeeded" && !outcome.error) {
        log.debug?.("Job succeeded", { jobId: job.id, jobType: job.jobType, attempt: outcome.attempt })
      } else if (outcome.kind === "succeeded" && outcome.error) {
        log.warn?.("Job succeeded with history error", { jobId: job.id, jobType: job.jobType, error: outcome.error })
      } else if (outcome.kind === "lease_lost") {
        log.warn?.("Job lease lost", { jobId: job.id, jobType: job.jobType, fence: job.fence?.resource, error: outcome.error })
      } else if (outcome.kind === "stalled") {
        log.error("Job stalled", { jobId: job.id, jobType: job.jobType, error: outcome.error })
      } else if (outcome.kind === "retried") {
        // handleJobError already logs retry; add historyError visibility
        if (outcome.error?.includes("history")) log.warn?.("Job retried with history error", { jobId: job.id, error: outcome.error })
      } else if (outcome.kind === "failed" || outcome.kind === "dead_letter") {
        log.error("Job failed", { jobId: job.id, jobType: job.jobType, kind: outcome.kind, error: outcome.error })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency ?? 1, Math.max(1, jobs.length)) }, () => worker()))
  log.info("Dispatch batch completed", {
    workerId: config.workerId,
    claimed: result.claimed,
    succeeded: result.succeeded,
    failed: result.failed,
    retried: result.retried,
    deadLettered: result.deadLettered,
    leaseLost: result.leaseLost,
    stalled: result.stalled,
    ...(result.released === undefined ? {} : { released: result.released, unsettled: result.unsettled }),
  })
  return result
}

/**
 * The store as the stop signal sees it: every call made through it fails before its I/O once the dispatcher is told to stop.
 * With a `releaseSignal` it is that signal that cuts calls off, so a claim in flight when the stop arrives is still returned
 * and can be released instead of holding its lease until it lapses.
 */
function stopGatedStore(config: { readonly store: JobStore; readonly signal?: AbortSignal; readonly releaseSignal?: AbortSignal }, clock: DispatcherClock): JobStore {
  return guardStop(config.store, JOB_STORE_IO, config.releaseSignal ?? config.signal, clock)
}

/** Whether a claim that has not started must be handed back: only a dispatcher with a `releaseSignal` hands claims back. */
function handingBack(config: { readonly signal?: AbortSignal; readonly releaseSignal?: AbortSignal }): boolean {
  return config.releaseSignal !== undefined && (config.releaseSignal.aborted || config.signal?.aborted === true)
}

/** Releases a claim because the process is shutting down. The store returns the attempt `start` counted, if it did. */
async function releaseForShutdown(args: DispatcherConfig & { job: StoredJob; log: DispatcherLogger; clock: DispatcherClock }, fence: FencingToken): Promise<JobOutcome> {
  const { job, store, log, clock } = args
  if (typeof store.release !== "function") return { kind: "lease_lost", error: "The job store has no release operation, so the claim lapses with its lease" }
  try {
    const released = await store.release({ jobId: job.id, fence, nextAttemptAt: clock.now(), reason: "Released at shutdown" })
    if (released.applied) {
      log.info("Job released at shutdown", { jobId: job.id, jobType: job.jobType })
      return { kind: "released" }
    }
    return { kind: "lease_lost", error: "Job lease was lost" }
  } catch (error) {
    log.warn("Job release at shutdown failed", { jobId: job.id, error: errorMessage(error) })
    return { kind: "lease_lost", error: errorMessage(error) }
  }
}

/**
 * The next-attempt time of a job handed back without consuming an attempt (release, or the markRetrying fallback of an
 * unknown-definition deferral): the dispatcher clock reading taken now, plus one lease duration. Call it immediately
 * before the store call that carries the result. Throws when the clock throws or does not return a valid date.
 */
function handBackTime(clock: DispatcherClock, leaseDurationMs: number): Date {
  const at = clock.now()
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new Error("clock returned an invalid date")
  return new Date(at.getTime() + leaseDurationMs)
}

/**
 * Hands a claimed job back after setup failed before its handler ran, or its handler had no capacity to start
 * (JobCapacityError), without consuming an attempt, so it does not sit
 * claimed until its lease lapses. Retried no sooner than one lease duration later: a persistent setup fault must not
 * spin on every tick. Never throws: the configured clock may be the thing that failed, and the other claimed jobs of the
 * batch still need to run. Without a release primitive, or when it fails, the lease simply lapses (lease_lost).
 */
async function handBack(args: DispatcherConfig & { job: StoredJob; log: DispatcherLogger; clock: DispatcherClock }, error: string, notice: string): Promise<JobOutcome> {
  const { job, store, workerId, leaseDurationMs, log, clock } = args
  if (!job.fence || typeof store.release !== "function") return { kind: "lease_lost", error }
  try {
    let nextAttemptAt: Date
    try {
      nextAttemptAt = handBackTime(clock, leaseDurationMs)
    } catch {
      nextAttemptAt = new Date(Date.now() + leaseDurationMs)
    }
    const released = await store.release({ jobId: job.id, fence: job.fence, nextAttemptAt, reason: boundJobErrorMessage(error) })
    if (released.applied) {
      log.warn(notice, { jobId: job.id, jobType: job.jobType, error })
      return { kind: "retried", error }
    }
  } catch (releaseError) {
    log.warn("Job release after setup failure failed", { jobId: job.id, error: errorMessage(releaseError) })
  }
  return { kind: "lease_lost", error }
}

/** Wins the execution race when the shutdown deadline arrives. */
const RELEASE = Symbol("release")

/** A claim clears `nextAttemptAt`, so the time waited is known only for a first attempt, which was due at `runAt`. */
function recordJobMetrics(metrics: MetricsPort | undefined, job: StoredJob, outcome: string, seconds: number, claimedAt: number): void {
  const labels = { [METRIC_LABELS.jobType]: String(job.jobType), [METRIC_LABELS.outcome]: outcome }
  recordMetric(metrics, METRIC_NAMES.jobRunDuration, seconds, labels)
  recordMetric(metrics, METRIC_NAMES.jobAttempts, job.attemptsCompleted + 1, labels)
  const due = job.nextAttemptAt ?? (job.attemptsCompleted === 0 ? job.runAt : null)
  if (due !== null) recordMetric(metrics, METRIC_NAMES.jobWaitDuration, Math.max(0, claimedAt - new Date(due).getTime()) / 1000, labels)
}

async function executeJob(args: DispatcherConfig & { job: StoredJob; log: DispatcherLogger; clock: DispatcherClock; runTrace?: TraceContext }): Promise<JobOutcome> {
  const { store, registry, workerId, leaseDurationMs, log, clock } = args
  // Calls before the handler runs honour the stop signal; the handler's own outcome transitions use `store` and always land.
  const gated = stopGatedStore(args, clock)
  let job = args.job
  // Attempts are counted only by `start`, so a claim that is not a reservation could run with no attempt counted, and retry
  // without bound. The store broke its contract and its state cannot be trusted: nothing is run, marked or released; the lease
  // is left to lapse and the violation is reported.
  if (job.reserved !== true) {
    const error = `STORE_CONTRACT_VIOLATION: claimDue returned job ${job.id} without reserved: true; attempts are counted at start, so the job was not run`
    log.error("Job store contract violation: claimed job is not a reservation", { jobId: job.id, jobType: job.jobType })
    return { kind: "lease_lost", error, contractViolation: true }
  }
  if (!job.fence) {
    log.warn?.("Claimed job missing claim token", { jobId: job.id, jobType: job.jobType })
    return { kind: "lease_lost", error: "Claimed job has no claim token" }
  }
  const fence = job.fence
  if (handingBack(args)) return releaseForShutdown(args, fence)

  // P1-08 fencing: a batch claim can wait behind an earlier job. Re-fence it
  // immediately before execution instead of trusting the lease it received in
  // the batch. This validates the fence atomically.
  try {
    const renewed = await renewWithDeadline(gated.renewLease({
      jobId: job.id,
      fence,
      extendByMs: leaseDurationMs,
    }), leaseDurationMs, clock)
    if (!renewed) {
      log.warn?.("Job lease re-fence rejected", { jobId: job.id, workerId, fence: fence.resource })
      return { kind: "lease_lost", error: "Job lease was lost" }
    }
  } catch (error) {
    if (handingBack(args)) return releaseForShutdown(args, fence)
    log.warn?.("Job lease re-fence threw", { jobId: job.id, workerId, error: errorMessage(error) })
    return { kind: "lease_lost", error: errorMessage(error) }
  }

  // Reserve versus start: a reserved job holds a lease but has spent no attempt. The attempt counts here, fenced on
  // the reservation's token, so a reservation that lapses while queued (or whose worker dies first) costs nothing.
  // The clock is read outside the try: a clock that fails is a setup failure of this job (it is handed back), not a lost lease.
  if (handingBack(args)) return releaseForShutdown(args, fence)
  const startNow = clock.now()
  let started: Awaited<ReturnType<JobStore["start"]>>
  try {
    started = await gated.start({ jobId: job.id, fence, now: startNow })
  } catch (error) {
    if (handingBack(args)) return releaseForShutdown(args, fence)
    log.warn?.("Job start threw", { jobId: job.id, workerId, error: errorMessage(error) })
    return { kind: "lease_lost", error: errorMessage(error) }
  }
  if (!started.applied || !started.job) {
    log.warn?.("Job start rejected; reservation lost", { jobId: job.id, fence, reason: started.reason })
    return { kind: "lease_lost", error: "Job lease was lost" }
  }
  job = started.job

  const resolved = resolveJobDefinition(registry, job)
  if (!resolved) return deferUnrunnableJob({ ...args, job }, fence, `Unknown job definition: ${job.jobType}@${job.jobVersion}`)
  const def = resolved.definition

  try {
    assertJobScopeMatches(job.executionScope, def.scope)
  } catch (error) {
    const message = errorMessage(error)
    const status = await markFailedState({ jobId: job.id, fence, error: message, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error: message } : { kind: "lease_lost", error: status.error ?? message }
  }

  // The run context comes only from the job's stored authority. A job with none, with one for another scope, or for a definition
  // version it may not run under, fails closed and is never handed to the handler.
  let runAuthority: ExecutionAuthorityContext
  try {
    runAuthority = resolveRunAuthority({
      stored: job.authority,
      recordScope: job.executionScope,
      recordDefinitionVersion: job.jobVersion,
      runDefinitionVersion: def.version,
    })
  } catch (error) {
    const message = errorMessage(error)
    const status = await markFailedState({ jobId: job.id, fence, error: message, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error: message } : { kind: "lease_lost", error: status.error ?? message }
  }

  const retryPolicy: RetryPolicy = {
    // Persisted job settings take precedence; undefined means no job override.
    maxAttempts: job.maxAttempts === undefined ? def.maxAttempts : job.maxAttempts,
    delayMs: def.retryDelayMs,
    backoffMultiplier: def.retryBackoffMultiplier,
  }
  try {
    validateRetryPolicy(retryPolicy)
  } catch (validationError) {
    const error = `Invalid retry policy: ${errorMessage(validationError)}`
    const status = await markFailedState({ jobId: job.id, fence, error, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error } : { kind: "lease_lost", error: status.error ?? error }
  }

  if (job.currentAttempt > retryPolicy.maxAttempts) {
    const error = `Job attempt ${job.currentAttempt} exceeds maxAttempts ${retryPolicy.maxAttempts}`
    const status = await markFailedState({ jobId: job.id, fence, error, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error } : { kind: "lease_lost", error: status.error ?? error }
  }

  // Revalidation is a host call made before the heartbeat exists, so it is bounded by half the lease, like a renewal.
  // A denial is permanent. A revalidator that could not answer (a retryable error, or the bound) says nothing about the
  // authority: the handler does not run and the attempt is retried within the retry policy, never dead-lettered on a blip.
  try {
    await revalidateWithDeadline(runAuthority, { kind: "job", id: job.id, type: job.jobType, version: job.jobVersion }, args.authorityRevalidator, leaseDurationMs, clock)
  } catch (error) {
    const message = boundJobErrorMessage(errorMessage(error))
    const attempt = job.attemptsCompleted + 1
    if (error instanceof DurableExecutionAuthorityError && error.kind === "retryable" && shouldRetry({ policy: retryPolicy, attempt })) {
      const nextAttemptAt = computeNextAttemptAt({ policy: retryPolicy, attempt, now: clock.now() })
      if (nextAttemptAt) {
        try {
          const status = await store.markRetrying({ jobId: job.id, fence, nextAttemptAt, error: message, attempt })
          if (status.applied) log.info("Job will retry: its authority could not be revalidated", { jobId: job.id, jobType: job.jobType, attempt, nextAttemptAt })
          return status.applied ? { kind: "retried", error: message } : { kind: "lease_lost", error: message }
        } catch (statusError) {
          return { kind: "lease_lost", error: errorMessage(statusError) }
        }
      }
    }
    const status = await markFailedState({ jobId: job.id, fence, error: message, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error: message } : { kind: "lease_lost", error: status.error ?? message }
  }

  let payload: Record<string, unknown>
  let unavailable: JobDefinitionUnavailableError | undefined
  try {
    payload = decodeJobPayload<Record<string, unknown>>(job.payload, (input) => {
      if (!resolved.upcast) return def.decodePayload(input)
      try {
        return registry.decode(job.jobType, job.jobVersion, input, def.version).payload as Record<string, unknown>
      } catch (error) {
        if (error instanceof JobDefinitionUnavailableError) unavailable = error
        throw error
      }
    })
  } catch (error) {
    // No upcaster path from the stored version on this worker: another worker
    // may still hold the stored version's definition.
    if (unavailable) return deferUnrunnableJob({ ...args, job }, fence, unavailable.message)
    const message = errorMessage(error)
    const status = await markFailedState({ jobId: job.id, fence, error: message, status: "dead_letter", attempt: job.currentAttempt }, store)
    return status.applied ? { kind: "dead_letter", error: message } : { kind: "lease_lost", error: status.error ?? message }
  }

  // Past the shutdown deadline the handler is not started at all.
  if (args.releaseSignal?.aborted) return releaseForShutdown({ ...args, job }, fence)

  const timeoutMs = args.timeoutPolicy?.timeoutMs ?? def.timeoutMs ?? leaseDurationMs
  const cancellationGraceMs = args.timeoutPolicy?.cancellationGraceMs ?? leaseDurationMs
  const controller = new AbortController()
  const startedAt = clock.now()
  let leaseLost = false
  let stopped = false
  let renewalInFlight: Promise<void> | undefined
  let resolveLeaseLost: (() => void) | undefined
  const leaseLostPromise = new Promise<never>((_, reject) => { resolveLeaseLost = () => reject(new Error("Job lease was lost")) })
  // The race below is the only consumer. When execute() throws before the race starts, a lease lost while the failure is
  // being recorded would otherwise reject with no handler attached and surface as an unhandled rejection.
  leaseLostPromise.catch(() => undefined)
  const markLeaseLost = (error: unknown): void => {
    if (leaseLost) return
    leaseLost = true
    controller.abort(error instanceof Error ? error : new Error("Job lease was lost"))
    resolveLeaseLost?.()
  }
  const renewCurrentLease = (): Promise<void> => {
    if (leaseLost) return Promise.reject(new Error("Job lease was lost"))
    // Once the dispatcher has finished with this claim (including a stalled,
    // abandoned execution), late job code must neither pass the fence nor
    // keep the lease alive.
    if (stopped) return Promise.reject(new Error("Job lease was lost: the claim is no longer active"))
    if (renewalInFlight) return renewalInFlight
    const operation = (async (): Promise<void> => {
      const renewed = await renewWithDeadline(store.renewLease({ jobId: job.id, fence, extendByMs: leaseDurationMs }), leaseDurationMs, clock)
      if (!renewed) throw new Error("Job lease was lost")
    })()
    const tracked: Promise<void> = operation.then(
      () => { if (renewalInFlight === tracked) renewalInFlight = undefined },
      (error: unknown) => {
        if (renewalInFlight === tracked) renewalInFlight = undefined
        markLeaseLost(error)
        throw error
      },
    )
    renewalInFlight = tracked
    return tracked
  }
  const execution = {
    ...createExecutionContext({
       executionId: args.idGenerator?.() ?? crypto.randomUUID(),
      jobId: job.id,
      jobType: job.jobType,
      jobVersion: job.jobVersion,
      attempt: job.currentAttempt,
      tenantId: job.executionScope.kind === "tenant" ? job.executionScope.tenantId : null,
      executionScope: job.executionScope,
      authority: runAuthority,
      correlationId: job.correlationId ?? "",
      startedAt,
      deadline: startedAt.getTime() + timeoutMs,
      ...(args.telemetry ? { telemetry: args.telemetry } : {}),
      signal: controller.signal,
      metadata: job.metadata ?? {},
      clock,
      assertLease: renewCurrentLease,
     }),
    ...(args.runTrace !== undefined ? { traceContext: args.runTrace } : {}),
    payload,
  }
  let heartbeatPromise: Promise<void> | undefined
  let resolveHeartbeatStop: (() => void) | undefined
  const heartbeatStop = new Promise<void>((resolve) => { resolveHeartbeatStop = resolve })
  // Aborted when execution finishes so the pending heartbeat timer is cleared
  // instead of keeping the process alive for up to leaseDurationMs / 3.
  const heartbeatAbort = new AbortController()
  const heartbeat = async (): Promise<void> => {
    while (!stopped) {
      try {
        await Promise.race([clock.sleep(Math.max(1, leaseDurationMs / 3), heartbeatAbort.signal), heartbeatStop])
      } catch (sleepError) {
        log.warn?.("Job heartbeat sleep failed; treating as lease lost", { jobId: job.id, error: errorMessage(sleepError) })
        const error = new Error("Job lease renewal failed")
        markLeaseLost(error)
        return
      }
      if (stopped) return
      try {
        await renewCurrentLease()
      } catch (renewError) {
        log.warn?.("Job heartbeat lease renewal failed", { jobId: job.id, error: errorMessage(renewError), fence: fence.resource })
        return
      }
    }
  }

  // Idempotent: ends the heartbeat and closes the claim's fence.
  const stopHeartbeat = async (): Promise<void> => {
    stopped = true
    heartbeatAbort.abort()
    resolveHeartbeatStop?.()
    await heartbeatPromise
  }

  let timedOut = false
  let executionPromise: Promise<JobResult> | undefined
  let timeoutId: unknown
  let onRelease: (() => void) | undefined
  try {
    const releasePromise = new Promise<typeof RELEASE>((resolve) => {
      if (args.releaseSignal === undefined) return
      onRelease = () => {
        // Resolved before the abort, so a handler that rejects from its abort listener cannot win the race as a failure.
        resolve(RELEASE)
        controller.abort(args.releaseSignal?.reason ?? new Error("Shutting down"))
      }
      args.releaseSignal.addEventListener("abort", onRelease, { once: true })
    })
    const timeoutPromise = new Promise<never>((_, reject) => {
      const callback = () => {
        timedOut = true
        const error = new Error(`Job ${job.id} timed out after ${timeoutMs}ms`)
        controller.abort(error)
        reject(error)
      }
      timeoutId = clock.setTimeout?.(callback, timeoutMs)
      if (timeoutId === undefined) timeoutId = setTimeout(callback, timeoutMs)
    })
    timeoutPromise.catch(() => undefined)
    heartbeatPromise = heartbeat()
    executionPromise = args.runWithin === undefined ? def.execute(execution) : args.runWithin({ kind: "job", key: job.jobType }, () => def.execute(execution))
    let executionResult: JobResult
    const first = await Promise.race([executionPromise, timeoutPromise, leaseLostPromise, releasePromise])
    if (first === RELEASE) {
      const settled = await settledWithin(executionPromise, args.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS)
      if (renewalInFlight) await renewalInFlight.catch(() => undefined)
      if (leaseLost) return { kind: "lease_lost", error: "Job lease was lost" }
      if (settled === undefined && args.releaseUnsettled !== true) {
        // Still running: releasing now would start the job elsewhere beside it. The claim is closed to late handler code
        // and no longer renewed, so it lapses with its lease as after a crash.
        await stopHeartbeat()
        reportUnsettled(args.releaseSignal, { kind: "job", id: job.id, type: job.jobType })
        log.warn("Job handler ignored the shutdown deadline; its claim is left to lapse", { jobId: job.id, jobType: job.jobType })
        return { kind: "unsettled" }
      }
      if (settled?.ok !== true || settled.value.success !== true) {
        // Interrupted, not failed: no attempt is spent. The claim is closed first, so late handler code cannot renew it.
        await stopHeartbeat()
        return await releaseForShutdown({ ...args, job }, fence)
      }
      executionResult = settled.value
    } else executionResult = first
    // Completion must not overtake a renewal that already started. Otherwise a
    // fast execution settlement can be committed while that renewal is about
    // to prove the claim stale.
    if (renewalInFlight) await renewalInFlight
    if (leaseLost) {
      if (executionPromise !== undefined) await waitForExecutionSettlement(executionPromise, cancellationGraceMs, clock)
      return { kind: "lease_lost", error: "Job lease was lost" }
    }
    if (!executionResult.success) {
      const error = resultError(executionResult)
      // Awaited inside the try so the heartbeat keeps the lease alive until the
      // retry/dead-letter transition has committed.
      return await handleJobError({ job, store, def, retryPolicy, fence, execution, error: errorMessage(error), failureKind: classifyFailure(error), now: () => clock.now(), log, onTransitionSettled: stopHeartbeat })
    }
    const completeArgs: CompleteJobArgs = { jobId: job.id, fence, attempt: job.currentAttempt }
    if (executionResult.data) {
      // Stores persist the result as JSON. A result that cannot be serialized would make markSucceeded throw after the
      // handler already ran, leaving the job running until its lease lapses and then re-executing the handler on every
      // later attempt. Fail it permanently here instead, once.
      try {
        JSON.stringify(executionResult.data)
      } catch (serializationError) {
        return await handleJobError({ job, store, def, retryPolicy, fence, execution, error: `Job result is not JSON-serializable: ${errorMessage(serializationError)}`, failureKind: "permanent", now: () => clock.now(), log, onTransitionSettled: stopHeartbeat })
      }
      completeArgs.result = executionResult.data
    }
    let status: Awaited<ReturnType<JobStore["markSucceeded"]>>
    try {
      status = await store.markSucceeded(completeArgs)
    } catch (statusError) {
      log.error("Job markSucceeded threw", { jobId: job.id, error: errorMessage(statusError), fence: fence.resource })
      return { kind: "lease_lost", error: errorMessage(statusError) }
    }
    if (!status.applied) {
      log.warn?.("Job markSucceeded not applied; lease lost", { jobId: job.id, fence: fence.resource, reason: status.reason })
      return { kind: "lease_lost", error: "Job lease was lost" }
    }
    if (status.historyError) log.warn?.("Job succeeded but history failed", { jobId: job.id, historyError: status.historyError })
    return status.historyError ? { kind: "succeeded", error: status.historyError, attempt: job.currentAttempt } : { kind: "succeeded", attempt: job.currentAttempt }
  } catch (error) {
    if (timedOut && executionPromise) {
      const settled = await waitForExecutionSettlement(executionPromise, cancellationGraceMs, clock)
      if (!settled) {
        // Abandon the claim: the still-running execution is fenced off (see
        // renewCurrentLease) and its lease lapses instead of being renewed.
        stopped = true
        return { kind: "stalled", error: `Job ${job.id} did not stop within the ${cancellationGraceMs}ms cancellation grace period.` }
      }
    }
    if (leaseLost) {
      if (executionPromise !== undefined) await waitForExecutionSettlement(executionPromise, cancellationGraceMs, clock)
      return { kind: "lease_lost", error: "Job lease was lost" }
    }
    if (!timedOut && error instanceof JobCapacityError) {
      await stopHeartbeat()
      return await handBack({ ...args, job }, errorMessage(error), "Job released: no capacity")
    }
    const message = timedOut ? `Job ${job.id} timed out after ${timeoutMs}ms` : errorMessage(error)
    return await handleJobError({ job, store, def, retryPolicy, fence, execution, error: message, failureKind: timedOut ? "retryable" : classifyFailure(error), now: () => clock.now(), log, onTransitionSettled: stopHeartbeat })
  } finally {
    if (onRelease) args.releaseSignal?.removeEventListener("abort", onRelease)
    await stopHeartbeat()
    if (timeoutId !== undefined) {
      if (clock.clearTimeout) clock.clearTimeout(timeoutId)
      else clearTimeout(timeoutId as ReturnType<typeof setTimeout>)
    }
  }
}

/**
 * The definition that runs a stored job: its exact version, or the latest
 * registered version of its type when that is newer (the payload is then
 * upcast through the registry). Undefined when this worker cannot run it.
 */
function resolveJobDefinition(registry: JobRegistry, job: StoredJob): { definition: JobDefinition; upcast: boolean } | undefined {
  const exact = registry.get(job.jobType, job.jobVersion)
  if (exact) return { definition: exact, upcast: false }
  let latest: JobDefinition | undefined
  for (const entry of registry.list()) {
    if (entry.definition.type === job.jobType && (!latest || entry.definition.version > latest.version)) latest = entry.definition
  }
  return latest && latest.version > job.jobVersion ? { definition: latest, upcast: true } : undefined
}

const UNRUNNABLE_SINCE = / \(unrunnable since (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\)$/

/**
 * When consecutive deferrals of an unrunnable job began. The marker lives in
 * the job's last error, written by the previous deferral's release: any other
 * transition (a retry or failure on a worker that can run the job) overwrites
 * it, so the window restarts. A missing, malformed, or future marker means
 * this is the first deferral.
 */
function unrunnableSince(lastError: string | null, now: Date): Date {
  const marked = lastError === null ? null : UNRUNNABLE_SINCE.exec(lastError)
  const since = marked ? Date.parse(marked[1]!) : Number.NaN
  return Number.isFinite(since) && since <= now.getTime() ? new Date(since) : now
}

/**
 * Hands back a job this worker cannot run (typically a rolling deploy where a
 * newer worker enqueued it) without consuming its attempt. Hand-backs are
 * bounded: once no worker has run the job for longer than the deferral window
 * since its first deferral, it is dead-lettered with UNKNOWN_JOB_DEFINITION
 * instead of circulating forever.
 */
async function deferUnrunnableJob(args: DispatcherConfig & { job: StoredJob; log: DispatcherLogger; clock: DispatcherClock }, fence: FencingToken, message: string): Promise<JobOutcome> {
  const { job, store, workerId, leaseDurationMs, log, clock } = args
  const attempt = job.currentAttempt
  const at = clock.now()
  const since = unrunnableSince(job.lastError, at)
  // The reason becomes the job's last error and carries the first-deferral
  // marker forward to the next worker that cannot run it.
  const error = `${message} (unrunnable since ${since.toISOString()})`
  const maxDeferralMs = args.unknownDefinitionMaxDeferralMs ?? DEFAULT_UNKNOWN_DEFINITION_MAX_DEFERRAL_MS
  if (at.getTime() - since.getTime() > maxDeferralMs) {
    const deadLetterError = `UNKNOWN_JOB_DEFINITION: ${message}; no worker could run the job within ${maxDeferralMs}ms of ${since.toISOString()}`
    log.error("Job dead-lettered: no runnable definition", { jobId: job.id, jobType: job.jobType, jobVersion: job.jobVersion, maxDeferralMs })
    const status = await markFailedState({ jobId: job.id, fence, error: deadLetterError, status: "dead_letter", attempt }, store)
    return status.applied ? { kind: "dead_letter", error: deadLetterError } : { kind: "lease_lost", error: status.error ?? deadLetterError }
  }
  // Hand-back time rule (docs/spec/execution.md, "Hand-back time"): every hand-back store call carries the dispatcher
  // clock reading taken immediately before that call is issued, plus one lease duration. The reading is never carried
  // over from an earlier call and never clamped against it: a slow failed call or a clock that moved backwards in the
  // meantime does not change what the next call is told.
  let nextAttemptAt = new Date(at.getTime() + leaseDurationMs)
  const stampHandBack = (): Date => {
    try { nextAttemptAt = handBackTime(clock, leaseDurationMs) } catch { /* keep the previous stamp, which is already one lease ahead of the decision */ }
    return nextAttemptAt
  }
  if (typeof store.release === "function") {
    // A transient release failure is tried once more before falling back to markRetrying, which consumes an attempt: a
    // job with a small budget must not be dead-lettered inside its deferral window by one store hiccup.
    for (let tries = 1; tries <= 2; tries++) {
      try {
        const released = await store.release({ jobId: job.id, fence, nextAttemptAt: tries === 1 ? nextAttemptAt : stampHandBack(), reason: boundJobErrorMessage(error) })
        if (released.applied) {
          log.warn("Job released: unknown definition", { jobId: job.id, jobType: job.jobType, jobVersion: job.jobVersion })
          return { kind: "retried", error }
        }
        return { kind: "lease_lost", error: "Job lease was lost" }
      } catch (releaseError) {
        log.warn("Job release failed", { jobId: job.id, error: errorMessage(releaseError), tries })
      }
    }
    stampHandBack()
  }
  try {
    const deferred = await store.markRetrying({ jobId: job.id, fence, nextAttemptAt, error: boundJobErrorMessage(error), attempt })
    if (deferred.applied) {
      log.warn("Job deferred: unknown definition", { jobId: job.id, jobType: job.jobType, jobVersion: job.jobVersion, attempt })
      return { kind: "retried", error }
    }
  } catch (deferError) {
    log.warn("Job deferral failed", { jobId: job.id, error: errorMessage(deferError) })
  }
  const status = await markFailedState({ jobId: job.id, fence, error, status: "dead_letter", attempt }, store)
  return status.applied ? { kind: "dead_letter", error } : { kind: "lease_lost", error: status.error ?? error }
}

function validateDispatcherConfig(config: DispatcherConfig): void {
  validateReleaseOptions(config)
  // Attempts are counted at start, never at claim: a store that cannot start a reservation is refused, not worked around.
  const store = config.store as Partial<JobStore> | undefined
  if (typeof store?.start !== "function" || store.capabilities === undefined || store.capabilities === null || store.capabilities.reserveStart !== true) {
    throw new ConfigurationError("The job store must implement start() and declare capabilities with reserveStart: true: attempts are counted at start, and a store that counts them at claim time is no longer supported")
  }
  if (typeof config.workerId !== "string" || config.workerId.trim().length === 0) throw new ConfigurationError("workerId must be a non-empty string")
  if (!Number.isInteger(config.claimLimit) || config.claimLimit < 1) throw new ConfigurationError("claimLimit must be a positive integer")
  const MAX_CLAIM_LIMIT = 100
  if (config.claimLimit > MAX_CLAIM_LIMIT) throw new ConfigurationError(`Claim limit ${config.claimLimit} exceeds the maximum ${MAX_CLAIM_LIMIT}. Fix: set claimLimit to ${MAX_CLAIM_LIMIT} or less.`)
  if (!Number.isFinite(config.leaseDurationMs) || config.leaseDurationMs <= 0) throw new ConfigurationError("leaseDurationMs must be positive")
  // leaseDurationMs is the default execution timeout, grace period and heartbeat basis.
  assertTimerDelayWithinLimit("leaseDurationMs", config.leaseDurationMs)
  if (config.timeoutPolicy) {
    if (!Number.isFinite(config.timeoutPolicy.cancellationGraceMs) || config.timeoutPolicy.cancellationGraceMs < 0) {
      throw new ConfigurationError("cancellationGraceMs must be finite and non-negative")
    }
    assertTimerDelayWithinLimit("cancellationGraceMs", config.timeoutPolicy.cancellationGraceMs)
    if (config.timeoutPolicy.timeoutMs !== undefined && (!Number.isFinite(config.timeoutPolicy.timeoutMs) || config.timeoutPolicy.timeoutMs <= 0)) {
      throw new ConfigurationError("timeoutMs must be finite and positive")
    }
    if (config.timeoutPolicy.timeoutMs !== undefined) assertTimerDelayWithinLimit("timeoutMs", config.timeoutPolicy.timeoutMs)
  }
  if (config.concurrency !== undefined && (!Number.isSafeInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > config.claimLimit)) throw new ConfigurationError("concurrency must be an integer from 1 to claimLimit. Fix: set concurrency inside that range, or remove it to run one job at a time.")
  assertAuthorityGapCheckInterval(config.authorityGapCheckIntervalMs, "authorityGapCheckIntervalMs")
  if (config.fairness !== undefined) {
    validateJobClaimFairness(config.fairness, config.requester)
    if (store?.capabilities?.tenantFairness !== true) throw new ConfigurationError("The job store does not declare capabilities.tenantFairness, so it would claim in plain priority order. Fix: use a store that implements fair claims, or remove fairness from the dispatcher config.")
  }
  if (config.unknownDefinitionMaxDeferralMs !== undefined && (!Number.isFinite(config.unknownDefinitionMaxDeferralMs) || config.unknownDefinitionMaxDeferralMs < 0)) {
    throw new ConfigurationError("unknownDefinitionMaxDeferralMs must be finite and non-negative")
  }
}

async function handleJobError(args: {
  job: StoredJob
  store: JobStore
  def: JobDefinition
  retryPolicy: RetryPolicy
  fence: FencingToken
  execution: Parameters<JobDefinition["execute"]>[0]
  error: string
  failureKind: FailureKind
  now: () => Date
  log: DispatcherLogger
  /** Called once the durable transition has settled, before any lifecycle hook runs. */
  onTransitionSettled?: () => Promise<void>
}): Promise<JobOutcome> {
  const { job, store, def, retryPolicy, fence, execution, failureKind, now, log } = args
  const error = boundJobErrorMessage(args.error)
  const settled = async (): Promise<void> => { await args.onTransitionSettled?.() }
  if (failureKind === "cancelled") {
    const status = await markFailedState({ jobId: job.id, fence, error, status: "cancelled", attempt: job.attemptsCompleted + 1 }, store)
    await settled()
    if (!status.applied) log.warn?.("Job cancelled transition not applied", { jobId: job.id, error: status.error ?? error, fence: fence.resource })
    return status.applied ? { kind: "failed", error } : { kind: "lease_lost", error: status.error ?? error }
  }
  const attempt = job.attemptsCompleted + 1
  if (failureKind === "retryable" && shouldRetry({ policy: retryPolicy, attempt })) {
    const nextAttemptAt = computeNextAttemptAt({ policy: retryPolicy, attempt, now: now() })
    if (nextAttemptAt) {
      const retryArgs: RetryJobArgs = { jobId: job.id, fence, nextAttemptAt, error, attempt }
      let status: Awaited<ReturnType<JobStore["markRetrying"]>>
      try {
        status = await store.markRetrying(retryArgs)
      } catch (statusError) {
        log.error("Job markRetrying threw", { jobId: job.id, error: errorMessage(statusError), fence: fence.resource })
        return { kind: "lease_lost", error: errorMessage(statusError) }
      } finally {
        await settled()
      }
       if (!status.applied) {
         log.warn?.("Job markRetrying not applied; lease lost", { jobId: job.id, fence: fence.resource, reason: status.reason })
         return { kind: "lease_lost", error }
       }
       if (status.historyError) {
         log.warn?.("Job retry history error", { jobId: job.id, historyError: status.historyError })
         return { kind: "retried", error: status.historyError }
       }
      log.info("Job will retry", { jobId: job.id, jobType: job.jobType, attempt, nextAttemptAt })
       if (def.onRetry) {
         if (status.transitionToken) execution.transitionToken = status.transitionToken
         try { await def.onRetry(execution, new Error(error)) }
         catch (hookError) { log.error("onRetry hook failed", { jobId: job.id, error: errorMessage(hookError) }); return { kind: "retried", error: `${error}; onRetry hook failed: ${errorMessage(hookError)}` } }
       }
      return { kind: "retried", error }
    }
  }
  let status: Awaited<ReturnType<JobStore["markFailed"]>>
  try {
    status = await store.markFailed({ jobId: job.id, fence, error, status: "dead_letter", attempt })
  } catch (statusError) {
    log.error("Job markFailed threw", { jobId: job.id, error: errorMessage(statusError), fence: fence.resource })
    return { kind: "lease_lost", error: errorMessage(statusError) }
  } finally {
    await settled()
  }
  if (!status.applied) {
    log.warn?.("Job markFailed not applied; lease lost", { jobId: job.id, fence: fence.resource, reason: status.reason })
    return { kind: "lease_lost", error }
  }
  if (status.historyError) log.warn?.("Job dead_letter history error", { jobId: job.id, historyError: status.historyError })
  if (status.historyError) return { kind: "dead_letter", error: `${error}; ${status.historyError}` }
  if (def.onMaxRetriesExceeded) {
    if (status.transitionToken) execution.transitionToken = status.transitionToken
    try { await def.onMaxRetriesExceeded(execution, new Error(error)) }
    catch (hookError) { log.error("onMaxRetriesExceeded hook failed", { jobId: job.id, error: errorMessage(hookError) }); return { kind: "dead_letter", error: `${error}; onMaxRetriesExceeded hook failed: ${errorMessage(hookError)}` } }
  }
  return { kind: "dead_letter", error: status.historyError ? `${error}; ${status.historyError}` : error }
}
