import type { SettingRules } from "../domain/settings"

/** How cached answers are kept. The same two names on an entity, a custom read and the runtime's `defaults`. */
export interface CacheSettings {
  /** How long an answer is served, in milliseconds. */
  readonly ttlMs?: number
  /** An answer larger than this many UTF-8 bytes as JSON is returned and not stored. */
  readonly maxEntryBytes?: number
}

/** Unset, `ttlMs` is the cache service's own, and an answer of any size is stored. */
export const CACHE_SETTING_RULES: SettingRules<CacheSettings> = Object.freeze({
  ttlMs: { min: 1, max: 31_536_000_000 },
  maxEntryBytes: { min: 1, max: 1_073_741_824 },
})
