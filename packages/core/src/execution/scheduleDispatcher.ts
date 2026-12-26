import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanError, endSpanOk, injectTraceContext, startSpan, type TracingPort } from "../telemetry/tracing"
import { validateReleaseOptions, reportUnsettled, DEFAULT_RELEASE_GRACE_MS } from "./release"
import { guardIo } from "../operation/ioGuard"
import { JOB_STORE_IO, SCHEDULE_STORE_IO } from "../operation/ioPorts"
import type { TimerClock } from "../kernel/clock"
import type { JobStore, NewJob, CronTimezoneAdapter, JobRequester, JobStatus, PriorScheduleExecutionStatus, ScheduleQuarantine } from "./types"
import { assertTimerDelayWithinLimit, MAX_SCHEDULE_FAILURE_COUNT, scheduleCorrelationId } from "./types"
import type { FencedScheduleClaim, ScheduleStore } from "./scheduleStore"
import { computeScheduleOccurrences, shouldFireSchedule, calculateNextRun } from "./scheduleCalculator"
import { ConfigurationError, ValidationError } from "../domain/errors"
import { MAX_DATE_MS } from "./retryPolicy"
import { isScheduleEffective } from "./scheduleLifecycle"
import { createTelemetryLogger, type TelemetryPort } from "../telemetry/telemetry"
import { deriveDurableExecutionAuthority, resolveRunAuthority, type DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"

const DEFAULT_SCHEDULE_CLAIM_LIMIT = 20
const DEFAULT_SCHEDULE_LEASE_MS = 30_000
const DEFAULT_MAX_QUEUE_ALL_OCCURRENCES = 50

export interface MaterializeResult {
  /** Claims released at shutdown. Present only when `releaseSignal` is configured. */
  released?: number
  /** Claims left to lapse because their processing was still running after the deadline and grace. Present only with `releaseSignal`. */
  unsettled?: number
  schedulesProcessed: number
  jobsEnqueued: number
  errors: string[]
  /**
   * queue_all schedules whose missed-occurrence backlog exceeded
   * maxQueueAllOccurrences this tick. Only the oldest occurrences were
   * enqueued; the schedule stays due so the rest drain on later ticks.
   */
  backlogTruncated?: string[]
  /**
   * Schedules the store quarantined while claiming this tick (an unreadable row is set aside, not claimed, and the rest of the batch
   * runs). Present only when the store quarantined something; clear a repaired row with `ScheduleQuarantineAdmin`.
   */
  quarantined?: ScheduleQuarantine[]
}

/** Clock/timer boundary used by schedule lease renewal. Timer handles are opaque. */
/** Lease-renewal clock: the canonical core TimerClock; `now()` must be fresh per call. */
export type ScheduleRenewalClock = TimerClock

const systemScheduleRenewalClock: ScheduleRenewalClock = {
  now: () => new Date(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Upper bound on schedules claimed per materialization tick, matching the job dispatcher claim limit. */
export const MAX_SCHEDULE_CLAIM_LIMIT = 100

/**
 * Backoff for a schedule whose materialization fails: the failing occurrence
 * is kept, but the schedule is not claimed again until the delay elapses. The
 * delay for the n-th consecutive failure is
 * `min(maxDelayMs, initialDelayMs * 2^(n-1))`; see scheduleFailureBackoffDelayMs.
 */
export interface ScheduleFailureBackoff { initialDelayMs: number; maxDelayMs: number }
export const DEFAULT_SCHEDULE_FAILURE_BACKOFF: Readonly<ScheduleFailureBackoff> = Object.freeze({ initialDelayMs: 5_000, maxDelayMs: 15 * 60_000 })

/**
 * Exponent cap of the failure backoff. initialDelayMs is at least 1 and maxDelayMs at most Number.MAX_SAFE_INTEGER
 * (below 2^53), so from this exponent on the delay is maxDelayMs; capping keeps 2^exponent finite for any count.
 */
const MAX_SCHEDULE_FAILURE_BACKOFF_EXPONENT = 53

/** Rejects a failure backoff that is not two positive safe integers with maxDelayMs >= initialDelayMs. */
export function validateScheduleFailureBackoff(backoff: ScheduleFailureBackoff): ScheduleFailureBackoff {
  if (!Number.isSafeInteger(backoff.initialDelayMs) || backoff.initialDelayMs < 1 || !Number.isSafeInteger(backoff.maxDelayMs) || backoff.maxDelayMs < backoff.initialDelayMs) {
    throw new ConfigurationError("Schedule failureBackoff requires positive integer delays with maxDelayMs >= initialDelayMs.")
  }
  return backoff
}

/**
 * The backoff delay after the `consecutiveFailures`-th failure in a row (1 for the first):
 * `min(maxDelayMs, initialDelayMs * 2^(consecutiveFailures-1))`, with the exponent capped so it never overflows.
 */
export function scheduleFailureBackoffDelayMs(consecutiveFailures: number, backoff: ScheduleFailureBackoff): number {
  validateScheduleFailureBackoff(backoff)
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 1) throw new ConfigurationError("Schedule consecutiveFailures must be a positive integer.")
  const exponent = Math.min(consecutiveFailures - 1, MAX_SCHEDULE_FAILURE_BACKOFF_EXPONENT)
  return Math.min(backoff.maxDelayMs, backoff.initialDelayMs * 2 ** exponent)
}

/** A claim's persisted failure counter as the ScheduleStore contract defines it (see ScheduleClaim.consecutiveFailures). */
function isScheduleFailureCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_SCHEDULE_FAILURE_COUNT
}

/** Upper bound on the failure message recorded on a schedule. */
const MAX_SCHEDULE_ERROR_LENGTH = 512

/** Keep persisted schedule payloads within the same durable admission budget as jobs. */
export const MAX_STORED_SCHEDULE_PAYLOAD_BYTES = 1024 * 1024

class ScheduleLeaseLostError extends Error {
  constructor(scheduleId: string, cause?: unknown) {
    super(`Schedule ${scheduleId} lease was lost.`, cause === undefined ? undefined : { cause })
    this.name = "ScheduleLeaseLostError"
  }
}

/**
 * The authority an occurrence job runs under: derived from the schedule's stored authority (same identity, scope and basis;
 * causation is this schedule). It fails closed (a permanent authority error that fails the schedule's advance) when the stored
 * authority is for another scope, or for a job version this schedule may not use. A schedule with no authority (created before
 * 0.4.3) returns undefined, so its jobs carry none and fail closed when they run.
 */
function scheduleOccurrenceAuthority(claim: FencedScheduleClaim, now: Date): DurableExecutionAuthorityV1 | undefined {
  const stored = claim.authority
  if (stored === null || stored === undefined) return undefined
  const checked = resolveRunAuthority({ stored, recordScope: claim.executionScope, recordDefinitionVersion: stored.definitionVersion, runDefinitionVersion: claim.jobVersion })
  return deriveDurableExecutionAuthority(checked.authority, {
    causation: { kind: "schedule", scheduleId: claim.scheduleId },
    definitionVersion: claim.jobVersion,
    now,
  })
}

export async function materializeDueSchedules(args: {
  scheduleStore: ScheduleStore
  jobStore: JobStore
  workerId: string
  /** Schedules claimed in one call. */
  limit?: number
  /** Missed runs of one `queue_all` schedule that are caught up in one call. */
  maxQueueAllOccurrences?: number
  now?: Date
  tzAdapter?: CronTimezoneAdapter
  telemetry?: TelemetryPort
  /** Optional tracing: a `xonava.schedule.run` span per claimed schedule; the jobs it enqueues continue it. */
  tracing?: TracingPort
  leaseDurationMs?: number
  /** Injectable clock and cancellable timers for lease renewal. */
  renewalClock?: ScheduleRenewalClock
  decodePayload?: (input: unknown) => Record<string, unknown>
  calendarExclusionProvider?: { isExcluded(key: string, instant: Date): Promise<boolean> }
  /** See ScheduleFailureBackoff; defaults to DEFAULT_SCHEDULE_FAILURE_BACKOFF. */
  failureBackoff?: ScheduleFailureBackoff
  /**
   * The dispatcher's stop signal. Once aborted, nothing is claimed and every schedule-store and job-store call fails before
   * its I/O: a claimed schedule keeps its lease until it lapses, is claimed again, and its idempotency-keyed job is not
   * duplicated. A schedule that fails because of the stop is not charged a failure.
   */
  signal?: AbortSignal
  /**
   * The shutdown deadline (docs/spec/execution.md, "Shutdown"). With it, `signal` only stops new work: claimed schedules not
   * yet processed are released at once, and the one being processed goes on until this signal aborts. Its claim is released
   * once its processing has stopped, if that happens within `releaseGraceMs`; otherwise it lapses with its lease. A release
   * charges no failure, and the idempotency key keeps the occurrence from being enqueued twice.
   */
  releaseSignal?: AbortSignal
  /** See `releaseSignal`. Default DEFAULT_RELEASE_GRACE_MS. */
  releaseGraceMs?: number
  /** Also release the claim of work still running after the grace (default false): see `DispatcherConfig.releaseUnsettled`. */
  releaseUnsettled?: boolean
}): Promise<MaterializeResult> {
  if (typeof args.workerId !== "string" || args.workerId.trim().length === 0) throw new ConfigurationError("Schedule workerId must be a non-empty string.")
  const limit = args.limit ?? DEFAULT_SCHEDULE_CLAIM_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SCHEDULE_CLAIM_LIMIT) throw new ConfigurationError(`Schedule claim limit must be an integer between 1 and ${MAX_SCHEDULE_CLAIM_LIMIT}.`)
  const result: MaterializeResult = { schedulesProcessed: 0, jobsEnqueued: 0, errors: [] }
  validateReleaseOptions(args)
  if (args.releaseSignal !== undefined) Object.assign(result, { released: 0, unsettled: 0 })
  if (args.signal?.aborted || args.releaseSignal?.aborted) return result
  // Releases go to the store itself: they are made after the signals that guard every other call have fired.
  const releasingStore = args.scheduleStore
  const cutOff = args.releaseSignal ?? args.signal
  if (cutOff !== undefined) {
    const guard = { clock: args.renewalClock ?? systemScheduleRenewalClock, io: { signal: cutOff } }
    args = { ...args, scheduleStore: guardIo(args.scheduleStore, SCHEDULE_STORE_IO, guard), jobStore: guardIo(args.jobStore, JOB_STORE_IO, guard) }
  }
  const now = args.now ?? new Date()
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new ConfigurationError("Schedule materialization time must be a valid Date.")
  const log = createTelemetryLogger(args.telemetry, "execution.schedule", () => new Date())
  const leaseDurationMs = args.leaseDurationMs ?? DEFAULT_SCHEDULE_LEASE_MS
  if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) throw new ConfigurationError("Schedule lease duration must be finite and positive.")
  assertTimerDelayWithinLimit("Schedule lease duration", leaseDurationMs)
  const failureBackoff = validateScheduleFailureBackoff(args.failureBackoff ?? DEFAULT_SCHEDULE_FAILURE_BACKOFF)

  const claims = await args.scheduleStore.claimDueSchedules({
    workerId: args.workerId,
    limit,
    now,
    leaseDurationMs,
    onQuarantined: (quarantine) => {
      // Detail-free on purpose: the id and a reason code, nothing from the row.
      ;(result.quarantined ??= []).push({ scheduleId: quarantine.scheduleId, reason: quarantine.reason })
      log.warn("Schedule quarantined", { workerId: args.workerId, scheduleId: quarantine.scheduleId, reason: quarantine.reason })
    },
  })
  log.info("Schedules claimed", { workerId: args.workerId, claimed: claims.length, leaseDurationMs })

  for (const claim of claims) {
    const release = async (): Promise<void> => {
      try {
        if (await releasingStore.releaseSchedule({ scheduleId: claim.scheduleId, fence: claim.fence })) result.released = (result.released ?? 0) + 1
      } catch (error) {
        log.warn("Schedule release at shutdown failed", { scheduleId: claim.scheduleId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (args.releaseSignal !== undefined && (args.releaseSignal.aborted || args.signal?.aborted === true)) {
      await release()
      continue
    }
    // At the deadline the claim in flight is given the grace to stop (its guarded store calls now fail), and released only
    // once it has: a claim whose processing is still running lapses with its lease, unless `releaseUnsettled` asks otherwise.
    let releasing: Promise<void> | undefined
    let interrupted = false
    let abandoned = false
    let grace: ReturnType<typeof setTimeout> | undefined
    let renewal: LeaseRenewal | undefined
    const onRelease = (): void => {
      if (args.releaseUnsettled === true) {
        releasing = release()
        return
      }
      grace = setTimeout(() => {
        abandoned = true
        result.unsettled = (result.unsettled ?? 0) + 1
        reportUnsettled(args.releaseSignal, { kind: "schedule", id: claim.scheduleId, type: claim.jobType })
        void renewal?.stop()
      }, args.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS)
    }
    args.releaseSignal?.addEventListener("abort", onRelease, { once: true })
    // Without a valid counter the backoff cannot be sized: the claim is reported as failed and its lease left to lapse.
    const failureCountValid = isScheduleFailureCount(claim.consecutiveFailures)
    const scheduleSpan = startSpan(args.tracing, SPAN_NAMES.scheduleRun, { kind: "producer", attributes: { [SPAN_ATTRIBUTES.jobType]: String(claim.jobType), [SPAN_ATTRIBUTES.jobVersion]: claim.jobVersion } })
    const scheduleTrace = args.tracing === undefined ? undefined : injectTraceContext(args.tracing, scheduleSpan)
    try {
      if (!failureCountValid) throw new ConfigurationError(`Schedule ${claim.scheduleId} was claimed without a valid consecutiveFailures count; the ScheduleStore must return the persisted failure counter.`)
      renewal = startLeaseRenewal({
        scheduleStore: args.scheduleStore,
        claim,
        leaseDurationMs,
        clock: args.renewalClock ?? systemScheduleRenewalClock,
      })
      const lifecycleExcluded = claim.lifecycle !== undefined && !isScheduleEffective(claim.lifecycle, now)
      // The calendar excludes individual occurrences: a single-run policy has only the claimed one, a queue_all backlog is
      // filtered occurrence by occurrence below.
      const calendarKey = claim.lifecycle?.calendarExclusionKey
      const isCalendarExcluded = async (occurrence: Date): Promise<boolean> => calendarKey !== undefined && await args.calendarExclusionProvider?.isExcluded(calendarKey, occurrence) === true
      const singleRun = claim.misfirePolicy.type !== "queue_all"
      if (lifecycleExcluded || (singleRun && await isCalendarExcluded(claim.nextRunAt))) {
        await advanceSchedule(args.scheduleStore, { scheduleId: claim.scheduleId, fence: claim.fence, nextRunAt: calculateNextRun(claim.cronExpression, now, claim.timezone, args.tzAdapter), lastRunAt: now, lastStatus: "skipped" })
        result.schedulesProcessed += 1
        continue
      }
      const scheduleTz = claim.timezone
      let requester: JobRequester
      if (claim.executionScope.kind === "tenant") {
        requester = { scope: "tenant", tenantId: claim.executionScope.tenantId, actorId: "system" }
      } else if (claim.executionScope.kind === "platform") {
        requester = { scope: "platform", actorId: "scheduler" }
      } else {
        requester = { scope: "system" }
      }

      const queueAllLimit = args.maxQueueAllOccurrences ?? DEFAULT_MAX_QUEUE_ALL_OCCURRENCES
      if (claim.misfirePolicy.type === "queue_all" && (!Number.isInteger(queueAllLimit) || queueAllLimit <= 0)) {
        throw new ConfigurationError("maxQueueAllOccurrences must be a positive integer")
      }

      const groupPriorExecutionStatus = await getPriorExecutionStatus({
        jobStore: args.jobStore,
        scheduleId: claim.scheduleId,
         // The missed schedule slot, not wall-clock time, is the occurrence identity.
         // This keeps fire_now idempotent after a crash and reclaim.
         currentOccurrence: claim.nextRunAt,
        requester,
      })
      const decision = shouldFireSchedule({
        schedule: {
          cronExpression: claim.cronExpression,
          timezone: scheduleTz,
          enabled: true,
          misfirePolicy: claim.misfirePolicy,
          overlapPolicy: claim.overlapPolicy,
          nextRunAt: claim.nextRunAt,
          lastRunAt: claim.lastRunAt,
          lastStatus: observedExecutionStatus(claim.lastStatus),
        },
        now,
        priorExecutionStatus: groupPriorExecutionStatus,
        ...(args.tzAdapter ? { tzAdapter: args.tzAdapter } : {}),
      })

      if (decision === "ignore" || decision === "skip") {
        await advanceSchedule(args.scheduleStore, {
          scheduleId: claim.scheduleId,
          fence: claim.fence,
          nextRunAt: calculateNextRun(claim.cronExpression, now, scheduleTz, args.tzAdapter),
          lastRunAt: now,
          lastStatus: "skipped",
        })
        result.schedulesProcessed++
        continue
      }

      // Only queue_all replays missed occurrences. fire_now, and skip within its
      // misfire window, fire a single run for the oldest due occurrence.
      const computedOccurrences = singleRun
        ? [claim.nextRunAt]
        : computeScheduleOccurrences({
            schedule: {
              cronExpression: claim.cronExpression,
              enabled: true,
              nextRunAt: claim.nextRunAt,
            },
            now,
            // Request one extra occurrence so a configured limit never discards work.
            // (clamped: an integer limit at or beyond Number.MAX_SAFE_INTEGER would make the count unsafe)
            maxCount: Math.min(queueAllLimit + 1, Number.MAX_SAFE_INTEGER),
            timezone: scheduleTz,
            ...(args.tzAdapter ? { tzAdapter: args.tzAdapter } : {}),
          })

      // Bounded per tick: enqueue the oldest queueAllLimit occurrences and advance
      // past the last one; the schedule remains due so the backlog drains on
      // subsequent ticks instead of failing forever.
      const backlogTruncated = claim.misfirePolicy.type === "queue_all" && computedOccurrences.length > queueAllLimit
      const occurrences = backlogTruncated ? computedOccurrences.slice(0, queueAllLimit) : computedOccurrences
      if (backlogTruncated) {
        result.backlogTruncated = [...(result.backlogTruncated ?? []), claim.scheduleId]
        log.warn("Schedule queue_all backlog truncated for this tick", { scheduleId: claim.scheduleId, maxQueueAllOccurrences: queueAllLimit, oldestOccurrence: claim.nextRunAt.toISOString() })
      }

      if (occurrences.length === 0) {
        await advanceSchedule(args.scheduleStore, {
          scheduleId: claim.scheduleId,
          fence: claim.fence,
          nextRunAt: calculateNextRun(claim.cronExpression, now, scheduleTz, args.tzAdapter),
          lastRunAt: now,
          lastStatus: "skipped",
        })
        result.schedulesProcessed++
        continue
      }

      // Overlap is evaluated per materialized occurrence: each occurrence is its
      // own identity, so the most recent prior job for THIS occurrence decides
      // whether a queue/skip overlap policy admits it. Every occurrence that has
      // a job (enqueued now or by an earlier, interrupted attempt) consumes one
      // of the schedule's remaining occurrences.
      const remainingOccurrences = claim.lifecycle?.remainingOccurrences
      let occurrencesFired = 0
      let calendarSkipped = 0
      let lastOccurrence: Date | undefined
      let lastJobStatus: PriorScheduleExecutionStatus | null = null
      for (const occurrence of occurrences) {
        if (remainingOccurrences !== undefined && occurrencesFired >= remainingOccurrences) break
        lastOccurrence = occurrence
        // An excluded occurrence is consumed without a job (and without using up a remaining occurrence); the rest of the
        // backlog is unaffected.
        if (!singleRun && await isCalendarExcluded(occurrence)) {
          calendarSkipped++
          continue
        }
        const idempotencyKey = `schedule:${claim.scheduleId}:${occurrence.toISOString()}`

        // P1-08 fencing: validate lease before any idempotency check or durable
        // enqueue. This prevents a stale worker from enqueueing after lease loss.
        await renewal?.assertHeld()

        // A previous attempt may have committed the job before failing to
        // advance the schedule. Avoid submitting that occurrence again. The
        // JobStore must also enforce this key atomically for concurrent runs
        // and fingerprint-conflict detection (P1-08 idempotency).
        const existingJob = await args.jobStore.getByIdempotencyKey({
          key: idempotencyKey,
          requester,
        })
        // Re-fence after the read so a lease lost during the lookup is not
        // ignored before the durable enqueue.
        await renewal?.assertHeld()

        // Overlap applies to every misfire policy, not only queue_all.
        const occurrenceDecision = shouldFireSchedule({
          schedule: {
            cronExpression: claim.cronExpression,
            timezone: scheduleTz,
            enabled: true,
            misfirePolicy: claim.misfirePolicy,
            overlapPolicy: claim.overlapPolicy,
            nextRunAt: claim.nextRunAt,
            lastRunAt: claim.lastRunAt,
            lastStatus: observedExecutionStatus(claim.lastStatus),
          },
          now,
          priorExecutionStatus: lastJobStatus ?? groupPriorExecutionStatus,
          ...(args.tzAdapter ? { tzAdapter: args.tzAdapter } : {}),
        })
        if (occurrenceDecision === "skip") continue

        if (existingJob) {
          lastJobStatus = jobStatusToPriorExecutionStatus(existingJob.status)
          occurrencesFired++
          continue
        }

        const occurrenceAuthority = scheduleOccurrenceAuthority(claim, now)
        const job: NewJob = {
          executionScope: claim.executionScope,
          jobType: claim.jobType,
          jobVersion: claim.jobVersion,
          payload: decodeSchedulePayload(claim.payload, args.decodePayload),
          runAt: singleRun ? now : occurrence,
          idempotencyKey,
          correlationId: scheduleCorrelationId(claim.scheduleId),
          ...(scheduleTrace !== undefined ? { traceContext: scheduleTrace } : {}),
          // queue overlap serializes execution: at most one occurrence of this
          // schedule runs at a time because claimDue never admits a second job
          // of the same partition while one is running.
          ...(claim.overlapPolicy.type === "queue" ? { partitionKey: `schedule:${claim.scheduleId}` } : {}),
        }

        // P2-04 durability: enqueue is the durable side effect; JobStore must
        // atomically enforce idempotencyKey + fingerprint. Log before enqueue
        // for observability.
        log.info("Enqueueing schedule occurrence", { scheduleId: claim.scheduleId, occurrence: occurrence.toISOString(), idempotencyKey })
        await args.jobStore.enqueue({
          requester,
          job,
          ...(occurrenceAuthority ? { authority: occurrenceAuthority } : {}),
        })
        result.jobsEnqueued++
        occurrencesFired++
        lastJobStatus = "queued"
      }
      if (!lastOccurrence) {
        throw new ValidationError(`Schedule ${claim.scheduleId} produced no occurrence`)
      }

      // P1-08 fencing: re-validate lease before final durable advance; prevents
      // a stale worker from advancing after lease expiry.
      await renewal?.assertHeld()
      const lastStatus = occurrencesFired === 0 && calendarSkipped > 0 ? "skipped" : "fired"
      const nextRun = calculateNextRun(
        claim.cronExpression,
        singleRun ? now : lastOccurrence,
        scheduleTz,
        args.tzAdapter,
      )
      if (!nextRun) throw new ValidationError(`Schedule ${claim.scheduleId} has no future occurrence for its cron expression.`)
      await advanceSchedule(args.scheduleStore, {
        scheduleId: claim.scheduleId,
        fence: claim.fence,
        nextRunAt: nextRun,
        lastRunAt: now,
        lastStatus,
        occurrencesFired,
      })
      log.info("Schedule advanced", { scheduleId: claim.scheduleId, nextRunAt: nextRun.toISOString(), lastStatus, occurrencesFired })

      result.schedulesProcessed++
    } catch (error) {
      endSpanError(scheduleSpan, error)
      // Interrupted by the shutdown deadline: not a failure of this schedule.
      if (args.releaseSignal?.aborted === true) {
        interrupted = true
        continue
      }
      const msg = error instanceof Error ? error.message : String(error)
      const isLeaseLost = error instanceof ScheduleLeaseLostError
      log.error(`Failed to process schedule`, {
        scheduleId: claim.scheduleId,
        workerId: args.workerId,
        fence: claim.fence.resource,
        error: msg,
        leaseLost: isLeaseLost,
      })

      // P2-04 observability: release lease on failure - don't advance past
      // failed occurrence, but back off so a persistently failing schedule
      // (it sorts first by nextRunAt) cannot starve healthy schedules.
      if (!isLeaseLost && failureCountValid && args.signal?.aborted !== true) {
        // This failure is the next one in a row; the store increments the persisted counter in the same fenced write.
        const consecutiveFailures = Math.min(claim.consecutiveFailures + 1, MAX_SCHEDULE_FAILURE_COUNT)
        // Clamped to the Date range: a very large maxDelayMs must not make retryAt an Invalid Date, whose toISOString()
        // would throw here and abort the whole tick.
        const retryAt = new Date(Math.min(now.getTime() + scheduleFailureBackoffDelayMs(consecutiveFailures, failureBackoff), MAX_DATE_MS))
        log.warn("Schedule failure backoff", { scheduleId: claim.scheduleId, consecutiveFailures, retryAt: retryAt.toISOString() })
        await args.scheduleStore.advanceSchedule({
          scheduleId: claim.scheduleId,
          fence: claim.fence,
          nextRunAt: claim.nextRunAt,
          lastRunAt: now,
          lastStatus: "failed",
          lastError: Array.from(msg).slice(0, MAX_SCHEDULE_ERROR_LENGTH).join(""),
          retryAt,
        }).catch((bestEffortError) => {
          // P2-04: best-effort lease release failure must be observable
          log.error("Failed to mark schedule failed after processing error", {
            scheduleId: claim.scheduleId,
            workerId: args.workerId,
            fence: claim.fence.resource,
            originalError: msg,
            bestEffortError: bestEffortError instanceof Error ? bestEffortError.message : String(bestEffortError),
          })
        })
      }

      result.errors.push(msg)
    } finally {
      // A no-op when the span already ended as failed.
      endSpanOk(scheduleSpan)
      args.releaseSignal?.removeEventListener("abort", onRelease)
      clearTimeout(grace)
      await releasing
      await renewal?.stop()
      if (interrupted && !abandoned && releasing === undefined) await release()
    }
  }

  log.info("Schedule materialization completed", {
    workerId: args.workerId,
    schedulesProcessed: result.schedulesProcessed,
    jobsEnqueued: result.jobsEnqueued,
    claimed: claims.length,
    errors: result.errors.length,
  })
  return result
}

/**
 * Schedule stores mark a claimed schedule `running` as the claim lease marker
 * and return the status observed BEFORE the claim, so a worker that crashed
 * while holding the claim makes the next claim observe "running". That marker
 * is not execution state: whether the previous occurrence is still busy is
 * decided by the (mandatory) prior-job lookup, never by the lease marker.
 */
function observedExecutionStatus(lastStatus: string | null): string | null {
  return lastStatus === "running" ? null : lastStatus
}

async function getPriorExecutionStatus(args: {
  jobStore: JobStore
  scheduleId: string
  currentOccurrence: Date
  requester: JobRequester
}): Promise<PriorScheduleExecutionStatus | null> {
  // A dedicated store primitive answers "what ran before this occurrence".
  // The store resolves the latest prior job in SQL (run_at < beforeOccurrence
  // ORDER BY run_at DESC LIMIT 1) so an unbounded stream of newer correlation
  // jobs can never hide the true prior execution, unlike a top-N list fetch.
  const prior = await args.jobStore.getLatestPriorScheduleExecution({
    scheduleId: args.scheduleId,
    beforeOccurrence: args.currentOccurrence,
    requester: args.requester,
  })
  if (!prior) return null
  return jobStatusToPriorExecutionStatus(prior.status)
}

function jobStatusToPriorExecutionStatus(status: JobStatus): PriorScheduleExecutionStatus {
  switch (status) {
    case "pending":
    case "retrying": return "queued"
    case "running": return "running"
    case "succeeded": return "completed"
    case "failed":
    case "dead_letter": return "failed"
    case "cancelled": return "cancelled"
  }
}

async function advanceSchedule(
  scheduleStore: ScheduleStore,
  args: Parameters<ScheduleStore["advanceSchedule"]>[0],
): Promise<void> {
  if (!await scheduleStore.advanceSchedule(args)) {
    throw new ScheduleLeaseLostError(args.scheduleId)
  }
}

interface LeaseRenewal {
  stop: () => Promise<void>
  assertHeld: () => Promise<void>
}

function startLeaseRenewal(args: {
  scheduleStore: ScheduleStore
  claim: FencedScheduleClaim
  leaseDurationMs: number
  clock: ScheduleRenewalClock
}): LeaseRenewal {
  let stopped = false
  let leaseLost = false
  let inFlight: Promise<void> | undefined
  let waitHandle: unknown
  let cancelWait: (() => void) | undefined
  let stopPromise: Promise<void> | undefined
  const renewalIntervalMs = Math.max(1, Math.floor(args.leaseDurationMs / 3))

  const lostError = (cause?: unknown): ScheduleLeaseLostError => new ScheduleLeaseLostError(args.claim.scheduleId, cause)

  const renewNow = (): Promise<void> => {
    if (leaseLost) return Promise.reject(lostError())
    if (inFlight) return inFlight

    const operation = (async (): Promise<void> => {
      let timeoutHandle: unknown
      try {
        const renewal = args.scheduleStore.renewScheduleLease({
          scheduleId: args.claim.scheduleId,
          fence: args.claim.fence,
          now: args.clock.now(),
          extendByMs: args.leaseDurationMs,
        })
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutHandle = args.clock.setTimeout(() => reject(lostError()), Math.max(1, Math.floor(args.leaseDurationMs / 2)))
        })
        const renewed = await Promise.race([renewal, timeout])
        if (!renewed) throw lostError()
      } catch (error) {
        // Renewal failure is permanent for this claim. A later completion must
        // never revive it, even when the backing store responds out of order.
        // The store's own error is kept as the cause, so an outage is not mistaken for another worker taking the lease.
        leaseLost = true
        throw error instanceof ScheduleLeaseLostError ? error : lostError(error)
      } finally {
        if (timeoutHandle !== undefined) args.clock.clearTimeout(timeoutHandle)
      }
    })()

    const tracked: Promise<void> = operation.then(
      () => {
        if (inFlight === tracked) inFlight = undefined
      },
      (error: unknown) => {
        if (inFlight === tracked) inFlight = undefined
        throw error
      },
    )
    inFlight = tracked
    return tracked
  }

  const waitForNextRenewal = (): Promise<boolean> => new Promise((resolve) => {
    let settled = false
    const settle = (elapsed: boolean): void => {
      if (settled) return
      settled = true
      waitHandle = undefined
      cancelWait = undefined
      resolve(elapsed)
    }
    waitHandle = args.clock.setTimeout(() => settle(true), renewalIntervalMs)
    cancelWait = () => {
      if (waitHandle !== undefined) args.clock.clearTimeout(waitHandle)
      settle(false)
    }
  })

  // The loop owns exactly one cancellable wait or one shared renewal promise.
  // A new interval starts only after the preceding renewal settles.
  const loopPromise = (async (): Promise<void> => {
    while (!stopped && !leaseLost) {
      try {
        if (!await waitForNextRenewal()) return
        if (stopped) return
        await renewNow()
      } catch {
        leaseLost = true
        return
      }
    }
  })()

  return {
    assertHeld: renewNow,
    stop: () => {
      if (stopPromise) return stopPromise
      stopped = true
      cancelWait?.()
      // loopPromise includes any background renewal. assertHeld uses that same
      // promise, so settling the loop leaves no renewal activity owned here.
      stopPromise = loopPromise.then(() => undefined)
      return stopPromise
    },
  }
}

function decodeSchedulePayload(payload: string, decoder?: (input: unknown) => Record<string, unknown>): Record<string, unknown> {
  if (typeof payload !== "string" || new TextEncoder().encode(payload).byteLength > MAX_STORED_SCHEDULE_PAYLOAD_BYTES) {
    throw new ValidationError(`Schedule payload exceeds the maximum of ${MAX_STORED_SCHEDULE_PAYLOAD_BYTES} bytes.`)
  }
  let parsed: unknown
  try {
    parsed = payload ? JSON.parse(payload) : {}
  } catch (error) {
    throw new ValidationError("Schedule payload is not valid JSON.", { cause: error })
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("Schedule payload must be a JSON object.")
  }
  return decoder ? decoder(parsed) : parsed as Record<string, unknown>
}
