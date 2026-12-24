import { assertIoActive, ioArgs, type IoContext } from "../operation/deadline"
import { ConfigurationError, RuntimeCapabilityError, RateLimitError, UnavailableError, ValidationError } from "../domain/errors"
import { waitForBestEffort } from "../resilience/bestEffort"

export interface RateLimitStore {
  readonly capabilities?: RateLimitStoreCapabilities
  increment(key: string, windowMs: number, io?: IoContext): Promise<{ count: number; resetAt: number }>
  consume?(request: RateLimitConsumeRequest, io?: IoContext): Promise<{ count: number; resetAt: number }>
}

/** A store whose bucket increment is a single atomic backend operation. */
export interface AtomicRateLimitStore extends RateLimitStore {
  incrementAtomically(key: string, windowMs: number, io?: IoContext): Promise<{ count: number; resetAt: number }>
  consumeAtomically?(request: RateLimitConsumeRequest, io?: IoContext): Promise<{ count: number; resetAt: number }>
}

export type RateLimitAlgorithm = "fixed-window" | "sliding-window" | "token-bucket"
export interface RateLimitStoreCapabilities { readonly algorithms: readonly RateLimitAlgorithm[]; readonly weightedCost: boolean }
export interface RateLimitConsumeRequest { readonly key: string; readonly windowMs: number; readonly algorithm: RateLimitAlgorithm; readonly cost: number }

export interface RateLimitConfig {
  max: number
  timeWindow: string | number
  algorithm?: RateLimitAlgorithm
  cost?: number
  consistency?: RateLimitConsistency
  failureMode?: RateLimitFailureMode
}

export type RateLimitConsistency = "atomic" | "best-effort"
export type RateLimitFailureMode = "fail-closed" | "fail-open"

export interface RateLimitPolicy {
  /** Atomic increments are the security-safe default. */
  consistency?: RateLimitConsistency
  /** Rate-limit infrastructure failures deny the request by default. */
  failureMode?: RateLimitFailureMode
}

export interface RateLimitCheckResult {
  allowed: boolean
  remaining: number
  resetAt: number
}

export function parseTimeWindowMs(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigurationError("Rate-limit time window must be a positive safe integer of milliseconds.")
    return value
  }
  if (typeof value !== "string") throw new ConfigurationError("Rate-limit time window must be a string or number.")
  const input = value.trim().toLowerCase()
  const match = input.match(/^(\d{1,9})\s*(ms|millisecond|milliseconds|s|second|seconds|m|minute|minutes|h|hour|hours|d|day|days)$/)
  if (!match) throw new ConfigurationError(`Rate-limit time window is not valid. Fix: use a positive number of milliseconds, or a string such as "1 minute" or "30s".`)

  const countText = match[1]
  const unit = match[2]
  if (countText === undefined || unit === undefined) throw new ConfigurationError(`Rate-limit time window is not valid. Fix: use a positive number of milliseconds, or a string such as "1 minute" or "30s".`)
  const count = Number.parseInt(countText, 10)
  const unitMs = unit === "ms" || unit.startsWith("millisecond") ? 1 : unit === "s" || unit.startsWith("second") ? 1000 : unit === "m" || unit.startsWith("minute") ? 60_000 : unit === "h" || unit.startsWith("hour") ? 3_600_000 : 86_400_000
  const result = count * unitMs
  if (!Number.isSafeInteger(result) || result <= 0) throw new ConfigurationError("Rate-limit time window must be a positive safe integer of milliseconds.")
  return result
}

function resolveConsistency(args: { consistency?: RateLimitConsistency; policy?: RateLimitPolicy }): RateLimitConsistency {
  if (args.consistency !== undefined && args.policy?.consistency !== undefined && args.consistency !== args.policy.consistency) {
    throw new ConfigurationError("Rate-limit consistency and policy options conflict, so the limit would behave differently from what was asked. Fix: set the consistency in one place.")
  }
  const consistency = args.consistency ?? args.policy?.consistency
  if (consistency !== undefined && consistency !== "atomic" && consistency !== "best-effort") throw new ConfigurationError("Rate-limit consistency is not recognised. Fix: use atomic or best-effort.")
  return consistency ?? "atomic"
}

function failOpenResult(limit: number, windowMs: number, nowMs: () => number): RateLimitCheckResult {
  return { allowed: true, remaining: limit, resetAt: nowMs() + windowMs }
}

export async function checkRateLimit(args: {
  store: RateLimitStore
  key: string
  limit: number
  windowMs: number
  policy?: RateLimitPolicy
  consistency?: RateLimitConsistency
  failureMode?: RateLimitFailureMode
  nowMs?: () => number
  algorithm?: RateLimitAlgorithm
  cost?: number
  /** The caller's signal and deadline. A cancelled or expired call fails before the store is touched, whatever the failure mode. */
  io?: IoContext
}): Promise<RateLimitCheckResult> {
  // The key is derived from request material (actor, IP, custom key), so a
  // blank key is reported as a client input problem.
  if (typeof args.key !== "string" || args.key.trim().length === 0) throw new ValidationError("Rate-limit key must be non-empty.")
  if (!Number.isSafeInteger(args.limit) || args.limit <= 0) throw new ConfigurationError("Rate-limit max must be a positive safe integer.")
  if (!Number.isSafeInteger(args.windowMs) || args.windowMs <= 0) throw new ConfigurationError("Rate-limit window must be a positive safe integer of milliseconds.")
  const algorithm = args.algorithm ?? "fixed-window"
  const cost = args.cost ?? 1
  if (!(["fixed-window", "sliding-window", "token-bucket"] as const).includes(algorithm)) throw new ConfigurationError("Rate-limit algorithm is not recognised. Fix: use fixed-window, sliding-window or token-bucket.")
  if (!Number.isSafeInteger(cost) || cost <= 0) throw new ConfigurationError("Rate-limit cost must be a positive safe integer.")
  const consistency = resolveConsistency(args)
  const failureMode = args.failureMode ?? args.policy?.failureMode ?? "fail-closed"
  if (failureMode !== "fail-open" && failureMode !== "fail-closed") throw new ConfigurationError("Rate-limit failure mode is not recognised. Fix: use fail-open or fail-closed.")
  if (args.failureMode !== undefined && args.policy?.failureMode !== undefined && args.failureMode !== args.policy.failureMode) throw new ConfigurationError("Rate-limit failure mode options conflict, so it is unclear whether to fail open. Fix: set the failure mode in one place.")
  // Fail-open is an availability trade-off that only makes sense for an
  // approximate limiter. An atomic (security) limit always fails closed, so
  // requesting both is a configuration error rather than a silent downgrade.
  if (failureMode === "fail-open" && consistency === "atomic") throw new ConfigurationError("Rate-limit fail-open requires best-effort consistency; atomic limits always fail closed.")
  const nowMs = args.nowMs ?? Date.now
  // A cancelled caller must not be waved through: this is not a store fault, so fail-open does not apply to it.
  assertIoActive(args.io, { now: () => new Date(nowMs()) })

  try {
    const atomicStore = isAtomicRateLimitStore(args.store) ? args.store : undefined
    if (consistency === "atomic" && !atomicStore) {
      throw new RuntimeCapabilityError("Atomic rate limiting needs a store with atomic increment, which this store lacks. Fix: bind an atomic rate-limit store, or declare consistency best-effort.", { capability: "atomicIncrement" })
    }

    const capabilities = args.store.capabilities
    if (capabilities && !capabilities.algorithms.includes(algorithm)) throw new RuntimeCapabilityError(`The rate-limit store does not support the ${algorithm} algorithm. Fix: use an algorithm the store lists in its capabilities, or bind another store.`, { capability: `rateLimitAlgorithm:${algorithm}` })
    if (cost !== 1 && capabilities?.weightedCost !== true) throw new RuntimeCapabilityError("The rate-limit store does not support a cost other than 1. Fix: use cost 1, or bind a store with weighted cost support.", { capability: "weightedRateLimitCost" })
    if ((algorithm !== "fixed-window" || cost !== 1) && (consistency === "atomic" ? !atomicStore!.consumeAtomically : !args.store.consume)) throw new RuntimeCapabilityError("The rate-limit store cannot consume for this algorithm or cost. Fix: bind a store that implements consume (or consumeAtomically for atomic consistency).", { capability: "rateLimitConsume" })
    const request = { key: args.key, windowMs: args.windowMs, algorithm, cost }
    // Declared fail-open: a store that hangs is a store that fails, so it is not waited for without limit either.
    const answered = failureMode === "fail-open" ? waitForBestEffort : <T>(work: Promise<T>): Promise<T> => work
    const bucket = await answered(consistency === "atomic"
      ? atomicStore!.consumeAtomically ? atomicStore!.consumeAtomically(request, ...ioArgs(args.io)) : atomicStore!.incrementAtomically(args.key, args.windowMs, ...ioArgs(args.io))
      : args.store.consume ? args.store.consume(request, ...ioArgs(args.io)) : args.store.increment(args.key, args.windowMs, ...ioArgs(args.io)))
    if (!Number.isFinite(bucket.count) || bucket.count < 0 || !Number.isFinite(bucket.resetAt)) {
      // A malformed bucket is a store fault, so failure-mode handling applies.
      throw new UnavailableError("Rate-limit store returned an invalid bucket.")
    }
    const remaining = Math.max(args.limit - bucket.count, 0)

    return {
      allowed: bucket.count <= args.limit,
      remaining,
      resetAt: bucket.resetAt,
    }
  } catch (error) {
    if (error instanceof RuntimeCapabilityError || error instanceof ConfigurationError) throw error
    if (failureMode === "fail-open" && consistency === "best-effort") return failOpenResult(args.limit, args.windowMs, nowMs)
    throw error
  }
}

function isAtomicRateLimitStore(store: RateLimitStore): store is AtomicRateLimitStore {
  return typeof (store as Partial<AtomicRateLimitStore>).incrementAtomically === "function"
}

export async function enforceRateLimit(args: {
  store: RateLimitStore
  key: string
  config: RateLimitConfig
  policy?: RateLimitPolicy
  consistency?: RateLimitConsistency
  failureMode?: RateLimitFailureMode
  nowMs?: () => number
  /** See `checkRateLimit`: a cancelled or expired caller fails before the store is touched. */
  io?: IoContext
}): Promise<RateLimitCheckResult> {
  if (!Number.isSafeInteger(args.config.max) || args.config.max <= 0) throw new ConfigurationError("Rate-limit max must be a positive safe integer.")
  for (const key of ["consistency", "failureMode"] as const) {
    if (args.config[key] !== undefined && ((args[key] !== undefined && args[key] !== args.config[key]) || (args.policy?.[key] !== undefined && args.policy[key] !== args.config[key]))) throw new ConfigurationError(`Rate-limit ${key} configuration conflicts with explicit options, so one would silently win. Fix: set it in one place.`)
  }
  const windowMs = parseTimeWindowMs(args.config.timeWindow)
  const result = await checkRateLimit({
    store: args.store,
    key: args.key,
    limit: args.config.max,
    windowMs,
    algorithm: args.config.algorithm ?? "fixed-window",
    cost: args.config.cost ?? 1,
    ...(args.policy !== undefined ? { policy: args.policy } : {}),
    ...((args.consistency ?? args.config.consistency) !== undefined ? { consistency: (args.consistency ?? args.config.consistency)! } : {}),
    ...((args.failureMode ?? args.config.failureMode) !== undefined ? { failureMode: (args.failureMode ?? args.config.failureMode)! } : {}),
    ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
    ...(args.io !== undefined ? { io: args.io } : {}),
  })

  if (!result.allowed) {
    throw new RateLimitError(Math.max(result.resetAt - (args.nowMs?.() ?? Date.now()), 0))
  }

  return result
}
