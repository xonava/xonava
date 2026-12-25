import { ConfigurationError } from "../domain/errors"

/** How often a dispatcher looks for work that waits without a stored execution authority: at start, then every 5 minutes. */
export const DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS = 5 * 60 * 1000

/** `0` checks on every tick (the pre-0.9 behaviour); a larger value spaces the checks. */
export function assertAuthorityGapCheckInterval(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new ConfigurationError(`${label} must be a non-negative integer number of milliseconds (0 checks on every tick). Fix: set it to 0 or a positive whole number of milliseconds.`)
}

const lastCheckedAt = new WeakMap<object, Map<string, number>>()

/**
 * True when this worker's authority-gap check is due: the first call for a (store, worker) pair is always due, later calls
 * only once `intervalMs` has passed. Due also records the check, so a failed check is retried at the next interval, not at
 * every tick. The state lives on the store object, so one process running several dispatchers keeps them independent.
 */
export function authorityGapCheckDue(store: object, workerId: string, now: Date, intervalMs: number | undefined): boolean {
  const interval = intervalMs ?? DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS
  let byWorker = lastCheckedAt.get(store)
  if (byWorker === undefined) { byWorker = new Map(); lastCheckedAt.set(store, byWorker) }
  const last = byWorker.get(workerId)
  const at = now.getTime()
  if (last !== undefined && at >= last && at - last < interval) return false
  byWorker.set(workerId, at)
  return true
}
