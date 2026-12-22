import { ConfigurationError } from "../domain/errors"

/** How long running work is given to stop, after the release signal aborts it, before its claim is handed back anyway. */
export const DEFAULT_RELEASE_GRACE_MS = 1_000
export const MAX_RELEASE_GRACE_MS = 60_000

/** Rejects a release setting that could not work, before anything is claimed. */
export function validateReleaseOptions(options: { readonly releaseSignal?: AbortSignal; readonly releaseGraceMs?: number }): void {
  if (options.releaseSignal !== undefined && !(options.releaseSignal instanceof AbortSignal)) throw new ConfigurationError("releaseSignal must be an AbortSignal. Fix: pass the releaseSignal of your shutdown coordinator, or remove it.")
  const grace = options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > MAX_RELEASE_GRACE_MS) throw new ConfigurationError(`releaseGraceMs must be an integer from 0 to ${MAX_RELEASE_GRACE_MS}. Fix: set releaseGraceMs inside that range, or remove it.`)
}

/** What `work` settled with inside `ms`, or undefined when it is still running or rejected. Leaves no timer behind. */
export function valueWithin<T>(work: Promise<T>, ms: number): Promise<{ readonly value: T } | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    work.then(
      (value) => { clearTimeout(timer); resolve({ value }) },
      () => { clearTimeout(timer); resolve(undefined) },
    )
  })
}
