import { ConfigurationError, TimeoutError } from "../domain/errors"
import { abortSignalError } from "../resilience/abortSignal"

import type { Clock } from "../kernel/clock"
export type { Clock } from "../kernel/clock"
export interface ExecutionDeadline { readonly expiresAt: Date }

/** Re-exported from the resilience layer, which owns it so foundation modules can use it too. */
export { abortSignalError } from "../resilience/abortSignal"

/** Throws CancelledError (or the framework error the signal was aborted with) when `signal` is aborted. */
export function assertSignalActive(signal: AbortSignal): void {
  if (signal.aborted) throw abortSignalError(signal)
}

/** Throws ConfigurationError for an invalid clock or deadline and TimeoutError once `deadline` has passed. */
export function assertDeadlineActive(deadline: ExecutionDeadline, clock: Clock): void {
  const now = clock.now().getTime()
  const expiresAt = deadline.expiresAt.getTime()
  if (!Number.isFinite(now) || !Number.isFinite(expiresAt)) throw new ConfigurationError("Execution clock and deadline must be valid dates")
  if (now >= expiresAt) throw new TimeoutError("operation deadline exceeded")
}

/** Throws CancelledError when `signal` is aborted and TimeoutError once `deadline` has passed. */
export function assertExecutionActive(signal: AbortSignal, deadline: ExecutionDeadline, clock: Clock): void {
  assertSignalActive(signal)
  assertDeadlineActive(deadline, clock)
}

/**
 * The cancellation context every I/O port accepts as its optional trailing `io` parameter (or `io` field of an
 * arguments object). A port call whose `io` is already aborted or past its deadline fails before the I/O starts;
 * `signal` is forwarded to drivers that can cancel in flight. Both members are optional: an absent `io` means unbounded.
 */
export interface IoContext {
  readonly signal?: AbortSignal
  readonly deadline?: ExecutionDeadline
}

/**
 * The pre-I/O check: the same abort and deadline checks as `assertExecutionActive`, each applied only when present.
 * Throws the error `assertExecutionActive` throws (CancelledError or the abort reason's framework error, TimeoutError).
 */
export function assertIoActive(io: IoContext | undefined, clock: Clock): void {
  if (io === undefined) return
  if (io.signal !== undefined) assertSignalActive(io.signal)
  if (io.deadline !== undefined) assertDeadlineActive(io.deadline, clock)
}

export function createExecutionDeadline(expiresAt: Date): ExecutionDeadline {
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) throw new ConfigurationError("Execution deadline must be a valid Date")
  const timestamp = expiresAt.getTime()
  return Object.freeze({ get expiresAt() { return new Date(timestamp) } })
}

/**
 * The trailing `io` argument of a forwarding wrapper: nothing when `io` is absent, so a wrapper that has no deadline or
 * signal to pass calls the inner port with exactly the arguments the caller gave it.
 */
export function ioArgs(io: IoContext | undefined): [] | [IoContext] {
  return io === undefined ? [] : [io]
}
