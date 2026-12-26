import { METRIC_LABELS, METRIC_NAMES, recordMetric, type MetricsPort } from "../telemetry/metrics"
import type { IoContext } from "../operation/deadline"
import { CanonicalJsonError } from "../serialization/canonicalJson"
import { sha256Hex } from "../serialization/sha256"
import { ConfigurationError, ValidationError } from "../domain/errors"
import { assertOptionNames } from "../domain/settings"
import { waitForBestEffort } from "../resilience/bestEffort"
import { exceedsEntryBytes } from "./entrySize"
import { emitTelemetry, explicitlySafeTelemetryAttributes, type TelemetryPort } from "../telemetry/telemetry"

const DEFAULT_CACHE_TTL_MS = 120_000

export const MAX_CACHE_KEY_DEPTH = 100
export const MAX_CACHE_KEY_KEYS = 10_000
export const MAX_CACHE_KEY_BYTES = 2 * 1024
export const MAX_CACHE_KEY_ITEMS = 10_000
export const MAX_CACHE_KEY_NODES = 10_000
export const MAX_CACHE_TAG_BYTES = 256
export const MAX_CACHE_TAGS_PER_CALL = 100
export const DEFAULT_MAX_CACHE_IN_FLIGHT = 1_000

/** Where generations of this instance's own fallback epoch start; no backend generation is spelled this way. */
const FALLBACK_GENERATION = "fallback:"
/**
 * A key nonce lives this many value TTLs, so a refill does not write a new one each time. It is retired by delete() and
 * set(), never by age; a longer life keeps nothing readable longer, since each value still has its own TTL.
 */
const KEY_NONCE_LIFETIMES = 10
/** Upper bound on a stored key nonce (a UUID is 36 characters). */
const KEY_NONCE_MAX_LENGTH = 64

const textEncoder = new TextEncoder()

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).byteLength
}

function assertCacheKey(key: string): void {
  if (typeof key !== "string" || utf8Bytes(key) > MAX_CACHE_KEY_BYTES) {
    throw new ValidationError(`Cache key must not exceed ${MAX_CACHE_KEY_BYTES} UTF-8 bytes`)
  }
}

function assertTag(tag: string): void {
  if (typeof tag !== "string" || tag.length === 0 || utf8Bytes(tag) > MAX_CACHE_TAG_BYTES) {
    throw new ValidationError(`Cache tag must be non-empty and not exceed ${MAX_CACHE_TAG_BYTES} UTF-8 bytes`)
  }
}

function assertTags(tags: readonly string[]): void {
  if (!Array.isArray(tags) || tags.length > MAX_CACHE_TAGS_PER_CALL) {
    throw new ValidationError(`Cache calls accept at most ${MAX_CACHE_TAGS_PER_CALL} tags`)
  }
  const unique = new Set<string>()
  for (const tag of tags) {
    assertTag(tag)
    if (unique.has(tag)) throw new ValidationError("Cache tags must be unique")
    unique.add(tag)
  }
}

function assertPositiveSafeInteger(value: number, name: string, ErrorType: typeof ValidationError | typeof ConfigurationError): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new ErrorType(`${name} must be a positive safe integer`)
}

function compareSerialized(left: unknown, right: unknown): number {
  const a = JSON.stringify(left) ?? ""
  const b = JSON.stringify(right) ?? ""
  return a < b ? -1 : a > b ? 1 : 0
}

function assertAcyclic(value: object, seen: Set<object>): void {
  if (seen.has(value)) {
    throw new CanonicalJsonError("Cache key parts do not accept cyclic structures")
  }
  seen.add(value)
}

interface CacheKeySerializationState { nodes: number }

function assertItemCount(count: number, kind: "array" | "Map" | "Set"): void {
  if (count > MAX_CACHE_KEY_ITEMS) {
    throw new CanonicalJsonError(`Cache key ${kind} exceeds the maximum of ${MAX_CACHE_KEY_ITEMS} items`)
  }
}

function sortForSerialization(
  value: unknown,
  state: CacheKeySerializationState,
  depth = 0,
  seen = new Set<object>(),
): unknown {
  if (depth > MAX_CACHE_KEY_DEPTH) {
    throw new CanonicalJsonError(`Cache key nesting exceeds the maximum depth of ${MAX_CACHE_KEY_DEPTH}`)
  }
  if (++state.nodes > MAX_CACHE_KEY_NODES) {
    throw new CanonicalJsonError(`Cache key exceeds the maximum of ${MAX_CACHE_KEY_NODES} nodes`)
  }
  if (typeof value === "string" && (value.length > MAX_CACHE_KEY_BYTES || utf8Bytes(value) > MAX_CACHE_KEY_BYTES)) {
    throw new CanonicalJsonError(`Cache key string exceeds the maximum of ${MAX_CACHE_KEY_BYTES} bytes`)
  }
  if (value === undefined) return { "$type": "undefined" }
  if (typeof value === "number" && Number.isNaN(value)) return { "$type": "NaN" }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { "$type": value > 0 ? "Infinity" : "-Infinity" }
  }
  if (value instanceof Date) {
    if (Object.getPrototypeOf(value) !== Date.prototype || Number.isNaN(Date.prototype.getTime.call(value))) {
      throw new CanonicalJsonError("Cache key parts do not accept invalid Date values")
    }
    return { "$type": "Date", "value": Date.prototype.toISOString.call(value) }
  }
  if (typeof value === "bigint") {
    return { "$type": "BigInt", "value": value.toString() }
  }
  if (value instanceof Map) {
    if (Object.getPrototypeOf(value) !== Map.prototype) throw new CanonicalJsonError("Cache key parts do not accept Map subclasses")
    assertAcyclic(value, seen)
    const entries = Array.from(Map.prototype.entries.call(value) as MapIterator<[unknown, unknown]>)
    assertItemCount(entries.length, "Map")
    const sorted = entries
      .map(([k, v]) => [sortForSerialization(k, state, depth + 1, seen), sortForSerialization(v, state, depth + 1, seen)] as const)
      .sort(compareSerialized)
    seen.delete(value)
    return { "$type": "Map", "value": sorted }
  }
  if (value instanceof Set) {
    if (Object.getPrototypeOf(value) !== Set.prototype) throw new CanonicalJsonError("Cache key parts do not accept Set subclasses")
    assertAcyclic(value, seen)
    const items = Array.from(Set.prototype.values.call(value) as SetIterator<unknown>)
    assertItemCount(items.length, "Set")
    const sorted = items
      .map((item) => sortForSerialization(item, state, depth + 1, seen))
      .sort(compareSerialized)
    seen.delete(value)
    return { "$type": "Set", "value": sorted }
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length > 0) throw new CanonicalJsonError("Cache key parts accept only plain arrays")
    assertAcyclic(value, seen)
    assertItemCount(value.length, "array")
    const names = Object.getOwnPropertyNames(value)
    if (names.length !== value.length + 1) throw new CanonicalJsonError("Cache key arrays must be dense and cannot contain extra properties")
    const items: unknown[] = []
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw new CanonicalJsonError("Cache key arrays must contain enumerable data properties")
      items.push(sortForSerialization(descriptor.value, state, depth + 1, seen))
    }
    seen.delete(value)
    return items
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    const prototype = Object.getPrototypeOf(record) as object | null
    if (prototype !== Object.prototype && prototype !== null) throw new CanonicalJsonError("Cache key parts accept only plain objects")
    if (Object.getOwnPropertySymbols(record).length > 0) throw new CanonicalJsonError("Cache key parts do not accept symbol keys")
    if (Object.hasOwn(record, "$type")) {
      throw new CanonicalJsonError("Cache key parts do not accept objects with a reserved $type key")
    }
    assertAcyclic(value, seen)
    const keys = Object.getOwnPropertyNames(record)
    if (keys.length > MAX_CACHE_KEY_KEYS) {
      throw new CanonicalJsonError(`Cache key object exceeds the maximum of ${MAX_CACHE_KEY_KEYS} keys`)
    }
    const result = keys
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        if (key.length > MAX_CACHE_KEY_BYTES || utf8Bytes(key) > MAX_CACHE_KEY_BYTES) throw new CanonicalJsonError(`Cache key property exceeds the maximum of ${MAX_CACHE_KEY_BYTES} bytes`)
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw new CanonicalJsonError("Cache key objects must contain enumerable data properties")
        acc[key] = sortForSerialization(descriptor.value, state, depth + 1, seen)
        return acc
      }, Object.create(null) as Record<string, unknown>)
    seen.delete(value)
    return result
  }
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value
  throw new CanonicalJsonError(`Cache key parts do not accept values of type ${typeof value}`)
}

export function serializeCacheKeyPart(value: unknown): string {
  const serialized = JSON.stringify(sortForSerialization(value, { nodes: 0 }))
  const bytes = new TextEncoder().encode(serialized).byteLength
  if (bytes > MAX_CACHE_KEY_BYTES) {
    throw new CanonicalJsonError(`Cache key part exceeds the maximum of ${MAX_CACHE_KEY_BYTES} bytes`)
  }
  return serialized
}

export function buildKey(prefix: string, scope: string, suffix: string): string {
  let encoded: string
  try {
    encoded = [prefix, scope, suffix].map((part) => encodeURIComponent(part)).join(":")
  } catch (error) {
    // encodeURIComponent throws URIError for lone surrogates; report it as an invalid key.
    throw new CanonicalJsonError("Cache key parts must be well-formed UTF-16 strings", { cause: error })
  }
  const bytes = new TextEncoder().encode(encoded).byteLength
  if (bytes > MAX_CACHE_KEY_BYTES) {
    throw new CanonicalJsonError(`Cache key exceeds the maximum of ${MAX_CACHE_KEY_BYTES} bytes`)
  }
  return encoded
}

/**
 * The key of a cached read, or `undefined` when the read cannot be keyed and must be served uncached.
 *
 * `part` describes the query, which a caller can make arbitrarily long. A key that fits {@link MAX_CACHE_KEY_BYTES} is
 * byte-identical to `buildKey(prefix, scope, serializeCacheKeyPart(part))`. Past the limit only the query part becomes
 * the SHA-256 of its full canonical serialisation; prefix and scope stay literal. A serialisation is JSON and never
 * starts with `sha256:`, so a digest cannot equal a literal part. `scope` is a function so that a scope the serialiser
 * refuses also means "uncached".
 */
export function buildBoundedKey(prefix: string, scope: () => string, part: unknown): string | undefined {
  try {
    const scopePart = scope()
    const serialized = JSON.stringify(sortForSerialization(part, { nodes: 0 }))
    const encode = (suffix: string) => [prefix, scopePart, suffix].map((value) => encodeURIComponent(value)).join(":")
    const literal = encode(serialized)
    if (utf8Bytes(literal) <= MAX_CACHE_KEY_BYTES) return literal
    const digest = encode(`sha256:${sha256Hex(textEncoder.encode(serialized))}`)
    return utf8Bytes(digest) <= MAX_CACHE_KEY_BYTES ? digest : undefined
  } catch (error) {
    // URIError: a lone surrogate in the prefix or scope.
    if (error instanceof CanonicalJsonError || error instanceof URIError) return undefined
    throw error
  }
}

export class CacheAdapterError extends Error {
  readonly operation: string

  constructor(operation: string, options?: { cause?: unknown }) {
    super(`Cache operation failed: ${operation}`, options)
    this.name = "CacheAdapterError"
    this.operation = operation
  }
}

/** A new cache miss was rejected before its resolver ran because the local single-flight limit was reached. */
export class CacheOverloadError extends Error {
  readonly maxInFlight: number

  constructor(maxInFlight: number) {
    super(`Cache resolver capacity exhausted (${maxInFlight} in flight)`)
    this.name = "CacheOverloadError"
    this.maxInFlight = maxInFlight
  }
}

export interface CacheAdapter {
  /** Backend consistency guarantees used by correctness-critical callers. */
  readonly capabilities?: CacheCapabilities
  get<T>(key: string, io?: IoContext): Promise<T | undefined>
  set<T>(key: string, data: T, ttlMs?: number, io?: IoContext): Promise<void>
  delete(key: string, io?: IoContext): Promise<boolean>
  has(key: string, io?: IoContext): Promise<boolean>
  clear(io?: IoContext): Promise<void>
  addToTag(tag: string, key: string, io?: IoContext): Promise<void>
  getTagKeys(tag: string, io?: IoContext): Promise<string[]>
  deleteTag(tag: string, io?: IoContext): Promise<void>
  /** Best-effort epoch primitives used to fence in-flight resolver writes. */
  getTagGeneration?(tag: string, io?: IoContext): Promise<string | undefined>
  /**
   * Optional batch form of {@link getTagGeneration}: one answer per requested tag, in the same order, from one backend
   * round trip where the backend allows. The cache falls back to one `getTagGeneration` call per tag when it is absent.
   */
  getTagGenerations?(tags: readonly string[], io?: IoContext): Promise<(string | undefined)[]>
  /** Atomically advances and returns a tag generation when the backend supports it. */
  advanceTagGeneration?(tag: string, io?: IoContext): Promise<string>
}

/**
 * Describes the consistency guarantees a cache backend can provide for
 * tag-based invalidation. Implementations should set the appropriate value
 * so callers can reason about correctness.
 */
export interface CacheCapabilities {
  /**
   * Whether the backend's tag generation tracking provides linearizable
   * (strong) or merely eventual consistency. When unset, callers should
   * assume eventual consistency.
   */
  tagGenerationConsistency?: "linearizable" | "eventual"
  /**
   * Whether generation and payload state is visible across every process and
   * instance ("shared") or only within the current JS process ("process").
   * Correctness-critical caches require shared scope so generation fencing
   * holds across the whole fleet, not just one event loop.
   */
  coherenceScope?: "process" | "shared"
  /**
   * The adapter's tag generations are its invalidation: they are linearizable and need no membership lists as a second
   * path. A best-effort cache service then writes no membership for an entry stored under a backend generation, and its
   * `invalidateTag` throws when the generation could not be advanced, instead of relying on the lists.
   */
  generationsDecideValidity?: boolean
}

export interface CacheConfig {
  adapter?: CacheAdapter
  /** How long a value stays when the call that writes it does not say. */
  ttlMs?: number
  telemetry?: TelemetryPort | CacheTelemetry
  /** Maximum unresolved, distinct resolver calls retained by this service. New misses fail before invoking the resolver. */
  maxInFlight?: number
  /**
   * Do not read or write tagged cache data when generation state cannot be
   * verified. When enabled, the cache service requires `getTagGeneration` and
   * `advanceTagGeneration` on the adapter and throws if they are absent.
   *
   * This flag requires the adapter to declare linearizable tag-generation
   * consistency, a shared coherence scope (generation state visible to every
   * process and instance), and the generation primitives.
   */
  correctnessCritical?: boolean
  /**
   * Re-read the tag generations after a tagged hit's payload read and serve the hit only if they did not move.
   * Default `true`. The generation is already part of the storage key, so a hit whose generation moved between the two
   * reads was current when the request began; `false` skips the second lookup and costs no freshness that a caller who
   * saw an invalidation complete before sending the request could observe.
   */
  recheckOnHit?: boolean
  /** Optional metrics: one `xonava.cache.lookups` count per `get` and `getOrSet`. */
  metrics?: MetricsPort
}

export interface CacheTelemetry {
  onError?: (event: { operation: string; key?: string; error: unknown }) => void
}

/** Settings of one `getOrSet` call. A lookup that joins one in flight takes the settings of the call that started it. */
export interface GetOrSetOptions {
  /**
   * A resolved value larger than this many UTF-8 bytes as JSON is returned and not stored: nothing at all is written for
   * it. A value that cannot be measured counts as larger. Unset: nothing is measured. The limit is about the answer and
   * the same over every adapter; the lookup that comes before it is still paid.
   */
  maxEntryBytes?: number
  /** Where failures of this lookup are reported, instead of the service's own `telemetry`. */
  telemetry?: TelemetryPort | CacheTelemetry
}

/** What a backend answered: a value (`undefined` is a miss), or that it could not be read. */
type BackendRead<T> = { readonly readable: true; readonly value: T | undefined } | { readonly readable: false; readonly error: unknown }

/**
 * A joinable single-flight lookup. `invalidated` lives on the entry itself, so
 * fencing a key retains no state once its resolver settles.
 */
interface InFlightLookup {
  readonly work: Promise<unknown>
  readonly fence: { invalidated: boolean }
  /** The key this lookup is joined under in `inFlight`. */
  readonly inFlightKey: string
}

const CACHE_OPTIONS = { adapter: true, ttlMs: true, telemetry: true, maxInFlight: true, correctnessCritical: true, recheckOnHit: true, metrics: true } as const

export class CacheService {
  private adapter: CacheAdapter
  private ttlMs: number
  /**
   * Instance-local deduplication map for in-flight cache resolutions.
   *
   * @note Stampede coalescing is per-CacheService instance and request-scoped,
   * NOT distributed. Concurrent requests to different instances or processes
   * will each independently resolve the same key. This is an optimization
   * boundary, never a correctness mechanism. A miss simply recomputes the value.
   */
  private readonly inFlight = new Map<string, InFlightLookup>()
  /**
   * The same lookups indexed by the caller's key (`<clear epoch>:<key>`). A tagged lookup is joined under its
   * generation-qualified storage key, which delete() and set() cannot derive, so they fence through this index.
   */
  private readonly inFlightByKey = new Map<string, Set<InFlightLookup>>()
  /** Unsettled resolver calls, including ones detached from `inFlight` by delete, set or clear. */
  private activeResolvers = 0
  /** One process-local fence shared by every tag; cardinality does not depend on caller input. */
  private localFallbackEpoch = 0n
  /** Fences every resolver write and single-flight group started before a clear. */
  private localClearEpoch = 0n
  private backendGenerationUnavailable = false
  private readonly maxInFlight: number
  private readonly telemetry: TelemetryPort | CacheTelemetry | undefined
  private readonly correctnessCritical: boolean
  private readonly recheckOnHit: boolean
  private readonly metrics: MetricsPort | undefined

  constructor(config: CacheConfig & { adapter: CacheAdapter }) {
    assertOptionNames<CacheConfig>("CacheService", CACHE_OPTIONS, config)
    this.adapter = config.adapter
    this.ttlMs = config.ttlMs ?? DEFAULT_CACHE_TTL_MS
    assertPositiveSafeInteger(this.ttlMs, "Cache ttlMs", ConfigurationError)
    this.maxInFlight = config.maxInFlight ?? DEFAULT_MAX_CACHE_IN_FLIGHT
    assertPositiveSafeInteger(this.maxInFlight, "Cache maxInFlight", ConfigurationError)
    this.telemetry = config.telemetry
    this.correctnessCritical = config.correctnessCritical === true
    this.recheckOnHit = config.recheckOnHit !== false
    this.metrics = config.metrics
    if (
      this.correctnessCritical &&
      (this.adapter.capabilities?.tagGenerationConsistency !== "linearizable" ||
        this.adapter.capabilities?.coherenceScope !== "shared" ||
        !this.adapter.getTagGeneration ||
        !this.adapter.advanceTagGeneration)
    ) {
      throw new CacheAdapterError("shared tag generation unavailable")
    }
  }

  /**
   * The cached value of `key`, or the resolver's, which is then stored.
   *
   * A stored value or key nonce that cannot be read, and a value that cannot be stored, are reported and never fail the
   * call, also in a correctness-critical cache: the resolver has the answer. While the nonce cannot be read nothing is
   * stored, because a delete on another instance could not be told from it. A tag generation that cannot be read still
   * fails a correctness-critical call, because it decides which value is valid. A backend that does not answer counts as one
   * that fails after `BEST_EFFORT_WAIT_MS`.
   */
  async getOrSet<T>(
    key: string,
    resolver: () => Promise<T>,
    tags: string[] = [],
    ttlMs?: number,
    options: GetOrSetOptions = {}
  ): Promise<T> {
    assertCacheKey(key)
    assertTags(tags)
    const clearEpoch = this.localClearEpoch
    const effectiveTtlMs = ttlMs ?? this.ttlMs
    assertPositiveSafeInteger(effectiveTtlMs, "Cache TTL", ValidationError)
    const { maxEntryBytes, telemetry = this.telemetry } = options
    if (maxEntryBytes !== undefined) assertPositiveSafeInteger(maxEntryBytes, "Cache maxEntryBytes", ValidationError)
    this.requireSharedGeneration(tags)
    // A tagged entry is stored under its generation and the key's nonce. delete() and set() cannot derive the
    // generation (they are not given the tags), so they retire the nonce instead; see keyNonceKey. The two reads do
    // not depend on each other, so they run together; the nonce is checked again before any write.
    const [generation, nonceRead] = tags.length > 0
      ? await Promise.all([this.getTagGeneration(tags), this.readKeyNonce(key, telemetry)])
      : [undefined, undefined]
    const joinKey = generation === undefined ? key : this.generationKey(key, generation)
    const nonceAtStart = nonceRead?.readable ? nonceRead.value : undefined
    const payload: BackendRead<T> = generation === undefined
      ? await this.read<T>(key, telemetry)
      : nonceAtStart === undefined ? { readable: true, value: undefined } : await this.read<T>(this.generationKey(key, generation, nonceAtStart), telemetry)
    const existing = payload.readable ? payload.value : undefined
    const unreadable = !payload.readable || nonceRead?.readable === false
    if (existing !== undefined && this.localClearEpoch === clearEpoch) {
      const currentGeneration = tags.length > 0 && this.recheckOnHit ? await this.getTagGeneration(tags) : generation
      if (this.localClearEpoch === clearEpoch && currentGeneration === generation) {
        this.countLookup("hit")
        return existing
      }
    }
    // `bypass`: the backend could not be read. `stale`: an entry was there but had been invalidated.
    this.countLookup(unreadable ? "bypass" : existing !== undefined ? "stale" : "miss")

    const inFlightKey = `${clearEpoch}:${joinKey}`
    const pending = this.inFlight.get(inFlightKey)
    if (pending) return pending.work as Promise<T>
    if (this.activeResolvers >= this.maxInFlight) throw new CacheOverloadError(this.maxInFlight)

    const fence = { invalidated: false }
    const stale = () => fence.invalidated || this.localClearEpoch !== clearEpoch
    // Defer resolver invocation until after `work` is installed below. This
    // makes the bound and same-key coalescing hold even for re-entrant resolvers.
    const keep = async (value: T): Promise<T> => {
      // `undefined` is how a miss reads back, so storing it would create an entry that can never be served (has() true,
      // every lookup re-running the resolver). It is returned to the caller and not cached.
      if (value === undefined) return value
      if (maxEntryBytes !== undefined && exceedsEntryBytes(value, maxEntryBytes)) return value
      // A delete elsewhere while the resolver ran would leave no trace: a nonce that is gone now looks like one that never was.
      if (nonceRead?.readable === false) return value
      if (tags.length > 0) {
        const currentGeneration = await this.getTagGeneration(tags)
        if (currentGeneration !== generation) return value
      }
      // A delete, set or clear after the resolver started means `value` may
      // predate the change; never write it back.
      if (stale()) return value
      let storageKey = key
      if (generation !== undefined) {
        // The key was deleted or set (here or on another instance) while the resolver ran: `value` may predate
        // that change, so it is not written.
        const nonceNow = await this.readKeyNonce(key, telemetry)
        if (!nonceNow.readable || nonceNow.value !== nonceAtStart) return value
        let nonce = nonceNow.value
        if (nonce === undefined) {
          nonce = crypto.randomUUID()
          const lifetime = Math.max(effectiveTtlMs, this.ttlMs) * KEY_NONCE_LIFETIMES
          if (!await this.store(this.keyNonceKey(key), nonce, Math.min(lifetime, Number.MAX_SAFE_INTEGER), telemetry)) return value
          if (stale()) return value
        }
        storageKey = this.generationKey(key, generation, nonce)
      }
      // A resolver may have started before a write invalidated its tags. Its
      // generation-qualified key is intentionally no longer readable.
      // A refused write may still have landed, so it is fenced and listed like any other.
      await this.store(storageKey, value, effectiveTtlMs, telemetry)
      if (stale()) {
        // The invalidation raced the backend write and may have landed first.
        // Evicting is always safe; leaving the older value behind is not.
        await this.remove(storageKey, telemetry)
        return value
      }

      // A correctness-critical cache retires entries through the generation alone: membership lists are never read for
      // invalidation, so writing them would only cost round trips and storage. The same holds when the adapter says so,
      // except for an entry stored while the backend's generations could not be read: only its membership reaches it
      // from another instance.
      const listed = !this.correctnessCritical && (!this.generationsDecideValidity() || generation?.startsWith(FALLBACK_GENERATION))
      if (listed) {
        await Promise.all(tags.map(async (tag) => {
          try {
            await this.adapter.addToTag(tag, storageKey)
          } catch {
            // Cache tags are an invalidation hint, not a correctness boundary.
          }
        }))
      }

      return value
    }
    const work = Promise.resolve().then(async () => {
      const value = await resolver()
      let settled = false
      try {
        return await waitForBestEffort(keep(value).finally(() => { settled = true }))
      } catch (error) {
        if (settled) throw error
        // The backend does not answer, and the caller has waited enough. The fence makes a write that still lands
        // remove itself, because a later delete could no longer reach it.
        fence.invalidated = true
        this.reportError("set", key, error, telemetry)
        return value
      }
    })

    const lookup: InFlightLookup = { work, fence, inFlightKey }
    this.inFlight.set(inFlightKey, lookup)
    const callerKey = `${clearEpoch}:${key}`
    let sameKey = this.inFlightByKey.get(callerKey)
    if (!sameKey) this.inFlightByKey.set(callerKey, sameKey = new Set())
    sameKey.add(lookup)
    this.activeResolvers++
    try {
      return await work
    } finally {
      this.activeResolvers--
      if (this.inFlight.get(inFlightKey) === lookup) this.inFlight.delete(inFlightKey)
      sameKey.delete(lookup)
      if (sameKey.size === 0 && this.inFlightByKey.get(callerKey) === sameKey) this.inFlightByKey.delete(callerKey)
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    assertCacheKey(key)
    const read = await this.read<T>(key)
    if (!read.readable) {
      if (this.correctnessCritical) throw read.error
      this.countLookup("bypass")
      return undefined
    }
    this.countLookup(read.value === undefined ? "miss" : "hit")
    return read.value
  }

  private countLookup(result: "hit" | "miss" | "stale" | "bypass"): void {
    if (this.metrics !== undefined) recordMetric(this.metrics, METRIC_NAMES.cacheLookups, 1, { [METRIC_LABELS.cacheResult]: result })
  }

  /** Reports a failure and leaves what follows from it to the caller. */
  private async read<T>(key: string, telemetry = this.telemetry): Promise<BackendRead<T>> {
    try {
      return { readable: true, value: await waitForBestEffort(this.adapter.get<T>(key)) }
    } catch (error) {
      this.reportError("get", key, error, telemetry)
      return { readable: false, error }
    }
  }

  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    assertCacheKey(key)
    const effectiveTtlMs = ttlMs ?? this.ttlMs
    assertPositiveSafeInteger(effectiveTtlMs, "Cache TTL", ValidationError)
    this.detachInFlight(key)
    // A direct write supersedes any tagged entry cached for this key.
    await this.remove(this.keyNonceKey(key))
    return this.write(key, value, effectiveTtlMs)
  }

  /**
   * Keeps a value that was just resolved. The caller already has it, and a value that is not kept is only resolved again, so a
   * backend that refuses (down, throttled, value too large) never fails the read, also in a correctness-critical cache.
   */
  private async store(key: string, value: unknown, ttlMs: number, telemetry: CacheConfig["telemetry"]): Promise<boolean> {
    try {
      await this.adapter.set(key, value, ttlMs)
      return true
    } catch (error) {
      this.reportError("set", key, error, telemetry)
      return false
    }
  }

  private async write<T>(key: string, value: T, ttlMs: number): Promise<void> {
    try {
      await this.adapter.set(key, value, ttlMs)
    } catch (error) {
      this.reportError("set", key, error)
      if (this.correctnessCritical) throw error
      // A cache write must not turn a best-effort cache into a request failure.
    }
  }

  async delete(key: string): Promise<boolean> {
    assertCacheKey(key)
    // Fence before awaiting the adapter, as clear() does, so a lookup that
    // started before this delete can neither repopulate the key nor be joined.
    this.detachInFlight(key)
    // Retiring the nonce makes every tagged entry for this key unreadable, on every instance sharing the backend.
    const removedTagged = await this.remove(this.keyNonceKey(key))
    const removedPlain = await this.remove(key)
    return removedPlain || removedTagged
  }

  private async remove(key: string, telemetry = this.telemetry): Promise<boolean> {
    try {
      return await this.adapter.delete(key)
    } catch (error) {
      this.reportError("delete", key, error, telemetry)
      if (this.correctnessCritical) throw error
      return false
    }
  }

  async has(key: string): Promise<boolean> {
    assertCacheKey(key)
    try {
      return await this.adapter.has(key)
    } catch (error) {
      this.reportError("has", key, error)
      if (this.correctnessCritical) throw error
      return false
    }
  }

  /**
   * Marks every current single-flight lookup for `key` stale, tagged or not,
   * and removes it from the join map. Its waiters still settle with the
   * resolver's result, its write is skipped, and new callers start a fresh
   * lookup. Lookups from an earlier clear epoch are already fenced by
   * `localClearEpoch`.
   */
  private detachInFlight(key: string): void {
    const callerKey = `${this.localClearEpoch}:${key}`
    const lookups = this.inFlightByKey.get(callerKey)
    if (!lookups) return
    for (const lookup of lookups) {
      lookup.fence.invalidated = true
      if (this.inFlight.get(lookup.inFlightKey) === lookup) this.inFlight.delete(lookup.inFlightKey)
    }
    this.inFlightByKey.delete(callerKey)
  }

  async clear(): Promise<void> {
    // Fence before awaiting the adapter so work already in progress can never
    // repopulate a generation that this instance will read after the clear.
    this.localClearEpoch += 1n
    this.advanceLocalFallbackEpoch()
    try {
      await this.adapter.clear()
    } catch (error) {
      this.reportError("clear", undefined, error)
      // Cache eviction is best effort.
    }
  }

  async invalidateTag(tag: string): Promise<void> {
    assertTag(tag)
    this.requireSharedGeneration([tag])
    const failure = await this.advanceTagGeneration(tag)
    // A shared, linearizable generation advance fences every pre-invalidation
    // key across all processes. Do not physically delete tag members in the
    // critical path: a stale tag index must never be allowed to delete a newer
    // reuse of the same key.
    if (this.correctnessCritical) return
    try {
      await this.adapter.deleteTag(tag)
    } catch (error) {
      this.reportError("invalidateTag", tag, error)
      // Cache invalidation is best effort.
    }
    // Without membership lists nothing else reaches other instances, so the caller must learn it did not happen.
    if (failure !== undefined && this.generationsDecideValidity()) throw new CacheAdapterError("advanceTagGeneration", { cause: failure })
  }

  private generationsDecideValidity(): boolean {
    return this.adapter.capabilities?.generationsDecideValidity === true && this.adapter.getTagGeneration !== undefined && this.adapter.advanceTagGeneration !== undefined
  }

  async invalidateTags(tags: string[]): Promise<void> {
    assertTags(tags)
    // Every tag is advanced even if one fails; the first failure is then reported. The advances are independent rows.
    const results = await Promise.allSettled(tags.map((tag) => this.invalidateTag(tag)))
    for (const result of results) if (result.status === "rejected") throw result.reason
  }

  async addToTag(tag: string, key: string): Promise<void> {
    assertTag(tag)
    assertCacheKey(key)
    try {
      await this.adapter.addToTag(tag, key)
    } catch (error) {
      this.reportError("addToTag", key, error)
      if (this.correctnessCritical) throw error
    }
  }

  private generationKey(key: string, generation: string, nonce?: string): string {
    return `__generation__:${serializeCacheKeyPart(nonce === undefined ? generation : `${nonce}|${generation}`)}:${key}`
  }

  /**
   * Where a key's nonce lives. The nonce is a random value shared by every instance on the backend and folded
   * into the storage key of each tagged entry for `key`. Deleting it (delete, set) orphans those entries without
   * knowing their tags; a later tagged write creates a fresh random nonce, so a retired or expired nonce can never
   * make old data readable again. `"nonce"` cannot collide with a real generation, which is never that string.
   */
  private keyNonceKey(key: string): string {
    return `__generation__:${serializeCacheKeyPart("nonce")}:${key}`
  }

  private async readKeyNonce(key: string, telemetry: CacheConfig["telemetry"]): Promise<BackendRead<string>> {
    const read = await this.read<unknown>(this.keyNonceKey(key), telemetry)
    if (!read.readable) return read
    const nonce = read.value
    const value = typeof nonce === "string" && nonce.length > 0 && nonce.length <= KEY_NONCE_MAX_LENGTH ? nonce : undefined
    return { readable: true, value }
  }

  private async getTagGeneration(tags: string[]): Promise<string | undefined> {
    if (tags.length === 0) return undefined
    if (!this.adapter.getTagGeneration) {
      if (this.correctnessCritical) throw new CacheAdapterError("getTagGeneration")
      return this.fallbackGeneration()
    }
    const epochAtStart = this.localFallbackEpoch
    try {
      const generations = await waitForBestEffort(this.readGenerations(tags))
      if (generations.length !== tags.length) throw new CacheAdapterError("getTagGenerations")
      for (const generation of generations) {
        if (generation !== undefined && (typeof generation !== "string" || utf8Bytes(generation) > MAX_CACHE_TAG_BYTES)) {
          throw new CacheAdapterError("getTagGeneration")
        }
      }
      if (this.backendGenerationUnavailable) {
        this.backendGenerationUnavailable = false
        this.advanceLocalFallbackEpoch()
        return this.remoteGeneration(tags, generations, this.localFallbackEpoch)
      }
      return this.remoteGeneration(tags, generations, epochAtStart)
    } catch (error) {
      if (this.correctnessCritical) throw error
      // Entering fallback is itself a fence. Remaining unavailable is stable,
      // allowing local fallback hits without retaining one value per tag.
      if (!this.backendGenerationUnavailable) {
        this.backendGenerationUnavailable = true
        this.advanceLocalFallbackEpoch()
      }
      return this.fallbackGeneration()
    }
  }

  private readGenerations(tags: string[]): Promise<(string | undefined)[]> {
    // Tags are unique (assertTags), so the answers line up with the request one to one.
    const batch = this.adapter.getTagGenerations
    if (!batch || tags.length < 2) return Promise.all(tags.map((tag) => this.adapter.getTagGeneration!(tag)))
    return batch.call(this.adapter, tags).then((answers) => {
      if (!Array.isArray(answers)) throw new CacheAdapterError("getTagGenerations")
      return answers
    })
  }

  /** Returns the backend's failure in best-effort mode; a correctness-critical service throws it. */
  private async advanceTagGeneration(tag: string): Promise<unknown> {
    // The backend generation is the shared fence: a value written under an
    // older generation is never read again, so instances sharing a backend
    // keep sharing entries. The instance-local epoch is advanced only when the
    // backend cannot advance, so this instance still stops serving entries it
    // was told to invalidate (best-effort mode).
    try {
      if (this.adapter.advanceTagGeneration) {
        await this.adapter.advanceTagGeneration(tag)
      } else {
        if (this.correctnessCritical) throw new CacheAdapterError("advanceTagGeneration")
        this.advanceLocalFallbackEpoch()
      }
    } catch (error) {
      if (this.correctnessCritical) {
        if (error instanceof CacheAdapterError) throw error
        throw new CacheAdapterError("advanceTagGeneration", { cause: error })
      }
      this.advanceLocalFallbackEpoch()
      return error
    }
    return undefined
  }

  private advanceLocalFallbackEpoch(): void {
    this.localFallbackEpoch += 1n
  }

  private fallbackGeneration(): string {
    return `${FALLBACK_GENERATION}${this.localFallbackEpoch}`
  }

  private remoteGeneration(tags: readonly string[], generations: readonly (string | undefined)[], epoch: bigint): string {
    const parts = [`local:${epoch}`, ...tags.flatMap((tag, index) => [tag, generations[index] ?? "0"])]
    const plain = JSON.stringify(parts)
    // A valid tag set (up to 100 tags of 256 bytes) can exceed the key-part limit. Past the limit the generation is
    // its SHA-256: still a function of every tag and generation, but bounded. The limit is measured as generationKey
    // will encode it, so smaller tag sets keep their readable form.
    if (utf8Bytes(JSON.stringify(plain)) <= MAX_CACHE_KEY_BYTES - KEY_NONCE_MAX_LENGTH - 1) return serializeCacheKeyPart(parts)
    return `sha256:${sha256Hex(textEncoder.encode(plain))}`
  }

  private requireSharedGeneration(tags: string[]): void {
    if (!this.correctnessCritical || tags.length === 0) return
    if (!this.adapter.getTagGeneration || !this.adapter.advanceTagGeneration) {
      throw new CacheAdapterError("shared tag generation unavailable")
    }
  }

  private reportError(operation: string, key: string | undefined, error: unknown, telemetry = this.telemetry): void {
    if (telemetry && "emit" in telemetry) {
      emitTelemetry(telemetry,{name:"cache.operation.failure",severity:"error",timestamp:new Date(),attributes:explicitlySafeTelemetryAttributes({operation,hasKey:key!==undefined,errorType:error instanceof Error?error.name:"unknown"})})
      return
    }
    try {
      telemetry?.onError?.({ operation, ...(key !== undefined ? { key } : {}), error })
    } catch {
      // Telemetry must never change cache semantics.
    }
  }
}
