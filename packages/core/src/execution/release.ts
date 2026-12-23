import { ConfigurationError } from "../domain/errors"

/** How long running work is given to stop, after the release signal aborts it, before the runner gives up on it. */
export const DEFAULT_RELEASE_GRACE_MS = 1_000
export const MAX_RELEASE_GRACE_MS = 60_000

/**
 * Thrown by a job handler that could not start its work for lack of capacity, such as a full worker pool. The dispatcher
 * releases the claim without consuming an attempt; the job is due again after one lease duration. Throw it only before
 * anything has taken effect.
 */
export class JobCapacityError extends Error {
  override readonly name = "JobCapacityError"
}

/** Rejects a release setting that could not work, before anything is claimed. */
export function validateReleaseOptions(options: { readonly releaseSignal?: AbortSignal; readonly releaseGraceMs?: number; readonly releaseUnsettled?: boolean }): void {
  if (options.releaseSignal !== undefined && !(options.releaseSignal instanceof AbortSignal)) throw new ConfigurationError("releaseSignal must be an AbortSignal. Fix: pass the releaseSignal of your shutdown coordinator, or remove it.")
  // Anything truthy would otherwise opt in to overlapping work, the string "false" included.
  if (options.releaseUnsettled !== undefined && typeof options.releaseUnsettled !== "boolean") throw new ConfigurationError("releaseUnsettled must be true or false. Fix: pass a boolean, or remove it.")
  const grace = options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > MAX_RELEASE_GRACE_MS) throw new ConfigurationError(`releaseGraceMs must be an integer from 0 to ${MAX_RELEASE_GRACE_MS}. Fix: set releaseGraceMs inside that range, or remove it.`)
}

/** How `work` settled inside `ms` (fulfilled with its value, or rejected), or undefined when it is still running. Leaves no timer behind. */
export function settledWithin<T>(work: Promise<T>, ms: number): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false } | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    work.then(
      (value) => { clearTimeout(timer); resolve({ ok: true, value }) },
      () => { clearTimeout(timer); resolve({ ok: false }) },
    )
  })
}

/** Claimed work that was still running after the shutdown deadline and its grace. It keeps its claim until the lease lapses. */
export interface UnsettledWork {
  readonly kind: "job" | "workflow" | "schedule" | "outbox" | "inbox"
  /** The job, workflow instance, schedule or message id. */
  readonly id: string
  /** The job or workflow type, event type or consumer key. */
  readonly type?: string
}

// Keyed by the release signal, so a coordinator hears from every runner given its signal with nothing else to wire.
const collectors = new WeakMap<AbortSignal, UnsettledWork[]>()

/** The list that fills with the unsettled work of every runner given `signal` as its `releaseSignal`. */
export function collectUnsettled(signal: AbortSignal): readonly UnsettledWork[] {
  const list: UnsettledWork[] = []
  collectors.set(signal, list)
  return list
}

export function reportUnsettled(signal: AbortSignal | undefined, work: UnsettledWork): void {
  if (signal !== undefined) collectors.get(signal)?.push(Object.freeze(work))
}
