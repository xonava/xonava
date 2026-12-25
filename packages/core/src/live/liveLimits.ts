import { ConfigurationError } from "../domain/errors"

/** What one hub allows. Every limit has a default; docs/guides/live-updates.md says how to choose them. */
export interface LiveLimits {
  /** Connections of this process (of this object, on Cloudflare), those being opened included. Default 10000. */
  readonly connections: number
  /** Connections of one caller in one scope. Default 20. */
  readonly connectionsPerPrincipal: number
  /** Subscriptions of one connection, those being authorized included. Default 100. */
  readonly subscriptionsPerConnection: number
  /** UTF-8 bytes of one message from a client. Default 4096. */
  readonly inboundBytes: number
  /** Messages a client may send per 10 seconds. The same number may arrive at once. Default 200. */
  readonly inboundMessagesPer10s: number
  /** A connection from which nothing arrived for this long is closed. Default 90000. */
  readonly idleMs: number
  /** Bytes that may wait for a slow client before it is closed. Default 262144. */
  readonly outboundBytes: number
}

/** When and how the hub checks access again, and how it groups signals. */
export interface LiveTimings {
  /** The longest time between two checks of a connection. Default 60000. */
  readonly recheckMs: number
  /** The time limit of one check: resolving the caller and authorizing every subscription. Default 10000. */
  readonly checkTimeoutMs: number
  /** Checks running at once. Default 16. */
  readonly checkConcurrency: number
  /** Equal signals within this time are sent once. 0 sends each at once. Default 50. */
  readonly coalesceMs: number
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = Object.freeze({
  connections: 10_000, connectionsPerPrincipal: 20, subscriptionsPerConnection: 100,
  inboundBytes: 4_096, inboundMessagesPer10s: 200, idleMs: 90_000, outboundBytes: 262_144,
})
export const DEFAULT_LIVE_TIMINGS: LiveTimings = Object.freeze({ recheckMs: 60_000, checkTimeoutMs: 10_000, checkConcurrency: 16, coalesceMs: 50 })

const BOUNDS: Readonly<Record<keyof LiveLimits | keyof LiveTimings, readonly [min: number, max: number]>> = {
  connections: [1, 1_000_000], connectionsPerPrincipal: [1, 1_000_000], subscriptionsPerConnection: [1, 10_000],
  inboundBytes: [256, 1_048_576], inboundMessagesPer10s: [1, 100_000], idleMs: [1_000, 86_400_000], outboundBytes: [1_024, 67_108_864],
  // A day is the longest a lost permission may stay in use.
  recheckMs: [1_000, 86_400_000], checkTimeoutMs: [10, 600_000], checkConcurrency: [1, 1_000], coalesceMs: [0, 10_000],
}

/** The defaults with the given values, each checked. An unknown name is refused: a misspelt limit would silently not apply. */
export function resolveLiveSettings<T extends LiveLimits | LiveTimings>(defaults: T, given: Partial<T> | undefined, label: string): T {
  const settings = { ...defaults }
  for (const [name, value] of Object.entries(given ?? {}) as [keyof T & keyof typeof BOUNDS, number | undefined][]) {
    if (!Object.hasOwn(defaults, name)) throw new ConfigurationError(`Live ${label} refused: "${String(name)}" is not one of them. Fix: use ${Object.keys(defaults).join(", ")}.`)
    if (value === undefined) continue
    const [min, max] = BOUNDS[name]
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new ConfigurationError(`Live ${label} refused: ${String(name)} must be a whole number from ${min} to ${max}. Fix: pass a valid ${String(name)}, or remove it for the default.`)
    settings[name] = value as T[typeof name]
  }
  return Object.freeze(settings)
}
