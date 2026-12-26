import { settingsWithDefaults, type SettingRules } from "../domain/settings"

/** What one hub allows. Every limit has a default; docs/guides/live-updates.md says how to choose them. */
export interface LiveLimits {
  /** Connections of this process (of this object, on Cloudflare), those being opened included. Default 10000. */
  readonly maxConnections: number
  /** Connections of one caller in one scope. Default 20. */
  readonly maxConnectionsPerPrincipal: number
  /** Subscriptions of one connection, those being authorized included. Default 100. */
  readonly maxSubscriptionsPerConnection: number
  /** UTF-8 bytes of one message from a client. Default 4096. */
  readonly maxInboundBytes: number
  /** Messages a client may send per 10 seconds. The same number may arrive at once. Default 200. */
  readonly maxInboundMessagesPer10s: number
  /** A connection from which nothing arrived for this long is closed. Default 90000. */
  readonly idleMs: number
  /** Bytes that may wait for a slow client before it is closed. Default 262144. */
  readonly maxOutboundBytes: number
  /** Signals one connection may have waiting while they are grouped or access is checked again. Above it the client is told to read everything again. Default 256. */
  readonly maxHeldSignals: number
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

export const LIVE_LIMIT_RULES: SettingRules<LiveLimits> = Object.freeze({
  maxConnections: { default: 10_000, min: 1, max: 1_000_000 }, maxConnectionsPerPrincipal: { default: 20, min: 1, max: 1_000_000 },
  maxSubscriptionsPerConnection: { default: 100, min: 1, max: 10_000 }, maxInboundBytes: { default: 4_096, min: 256, max: 1_048_576 },
  maxInboundMessagesPer10s: { default: 200, min: 1, max: 100_000 }, idleMs: { default: 90_000, min: 1_000, max: 86_400_000 },
  maxOutboundBytes: { default: 262_144, min: 1_024, max: 67_108_864 }, maxHeldSignals: { default: 256, min: 1, max: 10_000 },
})
export const LIVE_TIMING_RULES: SettingRules<LiveTimings> = Object.freeze({
  // A day is the longest a lost permission may stay in use.
  recheckMs: { default: 60_000, min: 1_000, max: 86_400_000 }, checkTimeoutMs: { default: 10_000, min: 10, max: 600_000 },
  checkConcurrency: { default: 16, min: 1, max: 1_000 }, coalesceMs: { default: 50, min: 0, max: 10_000 },
})

export const DEFAULT_LIVE_LIMITS = settingsWithDefaults("limits", LIVE_LIMIT_RULES, undefined) as LiveLimits
export const DEFAULT_LIVE_TIMINGS = settingsWithDefaults("timings", LIVE_TIMING_RULES, undefined) as LiveTimings
