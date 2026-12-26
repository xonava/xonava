import { ConfigurationError, FrameworkCoreError, TransactionRolledBackError, type PersistenceFailureClassification } from "../domain/errors"
import { computeBackoffDelayMs, validateBackoffPolicy, type BackoffPolicy } from "../resilience/backoff"
import { abortSignalError } from "../resilience/abortSignal"
import type { Clock, TimerClock } from "../kernel/clock"
import type { ExecutionDeadline } from "./deadline"

/** Failure classes a whole-operation retry may be triggered by. */
export type RetryableTransactionClassification = Extract<PersistenceFailureClassification, "deadlock" | "serialization_failure" | "lock_timeout">

export const RETRYABLE_TRANSACTION_CLASSIFICATIONS: readonly RetryableTransactionClassification[] = Object.freeze(["deadlock", "serialization_failure", "lock_timeout"] as const)

/** Declarative, serializable backoff between whole-operation attempts. Defaults: 25 ms, capped at 500 ms, doubling, equal jitter. */
export interface TransactionRetryBackoff {
  /** The first wait before the operation runs again. */
  initialMs?: number
  /** The longest wait before the operation runs again. */
  maxMs?: number
  /** Each further wait is this many times longer. */
  multiplier?: number
  /** `equal` (default) spreads retries; `none` is deterministic. */
  jitter?: "none" | "equal"
}

/**
 * Whole-operation retry. When an attempt fails before its transaction commits
 * with a persistence failure whose `classification` is listed in `on`, the whole
 * attempt (transaction begin through commit, including authorization, hooks,
 * reads, `execute`, audit and outbox staging) is replayed from the start with
 * fresh in-memory state. A single statement is never retried on its own.
 */
export interface TransactionRetryConfig {
  /** Total attempts including the first. Integer from 1 to 10. */
  maxAttempts: number
  on: readonly RetryableTransactionClassification[]
  backoff?: TransactionRetryBackoff
}

export const MAX_TRANSACTION_RETRY_ATTEMPTS = 10
const DEFAULT_BACKOFF = Object.freeze({ initialMs: 25, maxMs: 500, multiplier: 2, jitter: "equal" as const })

export interface ResolvedTransactionRetry {
  readonly maxAttempts: number
  readonly on: ReadonlySet<PersistenceFailureClassification>
  readonly policy: BackoffPolicy
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Validates and normalizes a retry declaration; throws ConfigurationError. */
export function resolveTransactionRetry(config: unknown, operationKey: string): ResolvedTransactionRetry {
  const label = `Transaction retry for operation ${operationKey}`
  if (!isRecord(config)) throw new ConfigurationError(`${label} must be an object.`)
  for (const key of Object.keys(config)) {
    if (key !== "maxAttempts" && key !== "on" && key !== "backoff") throw new ConfigurationError(`${label} has unknown property "${key}". Fix: use only maxAttempts, on and backoff.`)
  }
  const { maxAttempts, on, backoff } = config
  if (!Number.isSafeInteger(maxAttempts) || (maxAttempts as number) < 1 || (maxAttempts as number) > MAX_TRANSACTION_RETRY_ATTEMPTS) {
    throw new ConfigurationError(`${label} maxAttempts must be an integer from 1 to ${MAX_TRANSACTION_RETRY_ATTEMPTS}.`)
  }
  if (!Array.isArray(on) || on.length === 0) throw new ConfigurationError(`${label} must list at least one failure classification in "on".`)
  const triggers = new Set<PersistenceFailureClassification>()
  for (const entry of on as unknown[]) {
    if (!RETRYABLE_TRANSACTION_CLASSIFICATIONS.includes(entry as RetryableTransactionClassification)) {
      throw new ConfigurationError(`${label} cannot retry on ${typeof entry === "string" ? `"${entry}"` : "a non-string classification"}. Fix: use only ${RETRYABLE_TRANSACTION_CLASSIFICATIONS.join(", ")}.`)
    }
    triggers.add(entry as PersistenceFailureClassification)
  }
  if (backoff !== undefined && !isRecord(backoff)) throw new ConfigurationError(`${label} backoff must be an object.`)
  const given = (backoff ?? {})
  for (const key of Object.keys(given)) {
    if (key !== "initialMs" && key !== "maxMs" && key !== "multiplier" && key !== "jitter") throw new ConfigurationError(`${label} backoff has unknown property "${key}". Fix: use only initialMs, maxMs, multiplier and jitter.`)
  }
  const initialDelayMs = (given.initialMs ?? DEFAULT_BACKOFF.initialMs) as number
  const policy = validateBackoffPolicy({
    maxAttempts: maxAttempts as number,
    initialDelayMs,
    // An explicit larger initial delay must not be rejected by the default cap.
    maxDelayMs: (given.maxMs ?? Math.max(DEFAULT_BACKOFF.maxMs, typeof initialDelayMs === "number" ? initialDelayMs : 0)) as number,
    backoffMultiplier: (given.multiplier ?? DEFAULT_BACKOFF.multiplier) as number,
    jitter: (given.jitter ?? DEFAULT_BACKOFF.jitter) as BackoffPolicy["jitter"],
  }, `${label} backoff`)
  return Object.freeze({ maxAttempts: maxAttempts as number, on: triggers, policy })
}

/**
 * Decides from the failure alone whether the attempt may be replayed. Retry is
 * safe only when the transaction certainly did not commit: the attempt's
 * callback threw (the provider rolls the transaction back) or the provider
 * reported TransactionRolledBackError at COMMIT. Any other failure after the
 * callback returned has an unknown commit outcome and is never retried. The
 * only signal read is the error's `classification`; core holds no driver knowledge.
 */
export function isRetryableTransactionFailure(retry: ResolvedTransactionRetry, error: unknown, callbackFailed: boolean): boolean {
  if (!callbackFailed && !(error instanceof TransactionRolledBackError)) return false
  if (!(error instanceof FrameworkCoreError)) return false
  return retry.on.has((error as { classification?: PersistenceFailureClassification }).classification as PersistenceFailureClassification)
}

/**
 * Delay before the attempt after `failedAttempt`, or `undefined` when waiting
 * would reach the deadline (the caller then surfaces the last error).
 */
export function transactionRetryDelayMs(retry: ResolvedTransactionRetry, failedAttempt: number, clock: Clock, deadline: ExecutionDeadline, random?: () => number): number | undefined {
  const delayMs = computeBackoffDelayMs(retry.policy, failedAttempt, random)
  const remaining = deadline.expiresAt.getTime() - clock.now().getTime()
  if (!Number.isFinite(remaining) || remaining <= delayMs) return undefined
  return delayMs
}

/**
 * Waits `delayMs`, cut short by the signal. Timers use the injected clock when
 * it is a TimerClock so tests are deterministic; otherwise the global timer.
 */
export function waitForRetry(delayMs: number, signal: AbortSignal, clock: Clock): Promise<void> {
  if (signal.aborted) return Promise.reject(abortSignalError(signal))
  if (delayMs <= 0) return Promise.resolve()
  const timers = clock as Partial<TimerClock>
  const schedule = typeof timers.setTimeout === "function" && typeof timers.clearTimeout === "function"
    ? { set: timers.setTimeout.bind(clock), clear: timers.clearTimeout.bind(clock) }
    : { set: (cb: () => void, ms: number): unknown => setTimeout(cb, ms), clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => { schedule.clear(timer); reject(abortSignalError(signal)) }
    const timer = schedule.set(() => { signal.removeEventListener("abort", onAbort); resolve() }, delayMs)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
