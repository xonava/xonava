import type { CacheAdapter } from "@xonava/core/cache"
import { resolveIntegerSetting } from "../drizzle-shared/integerSetting"
import { ConfigurationError } from "@xonava/core/domain"
import { assertCacheTtl, decodeCacheValue, encodeCacheValue } from "./cacheValueCodec"

const TAG_PREFIX = "__tag__"

export const DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES = 10_000
/** Maximum entries inspected for expiry by the opportunistic sweep per operation. */
const DEFAULT_SWEEP_BATCH = 32

export interface InMemoryCacheAdapterOptions {
  /**
   * Upper bound on stored values. When full, the least recently used entry is
   * evicted (Map insertion order; reads and writes refresh recency).
   * Defaults to {@link DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES}.
   */
  maxEntries?: number
  /**
   * Entry bound for rate-limit buckets (keys built by `buildKey("rate", ...)`), which live in their own namespace so a
   * flood of caller-chosen bucket keys cannot evict cached pages. Defaults to {@link DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES}.
   */
  maxRateLimitEntries?: number
  /** Entry bound for key nonces, which also have their own namespace. Defaults to {@link DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES}. */
  maxNonceEntries?: number
  /**
   * Bound on the encoded size of the cached pages namespace in UTF-16 code units. The least recently used pages are
   * evicted until a new one fits. Unset means no byte bound.
   */
  maxBytes?: number
  /** A value whose encoded size exceeds this is not stored (and any older value under its key is dropped). Unset means no bound. */
  maxEntryBytes?: number
  /** Expired entries removed by one call's amortized sweep (default 32, 1 to 10 000). Larger clears expired entries sooner and costs more on that call. */
  sweepBatch?: number
}

type Namespace = "page" | "rateLimit" | "nonce"
const RATE_LIMIT_KEY_PREFIX = "rate:"
const NONCE_KEY_PREFIX = '__generation__:"nonce":'
function namespaceOf(key: string): Namespace {
  return key.startsWith(RATE_LIMIT_KEY_PREFIX) ? "rateLimit" : key.startsWith(NONCE_KEY_PREFIX) ? "nonce" : "page"
}
function assertPositiveOption(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new ConfigurationError(`InMemoryCacheAdapter ${name} must be a positive safe integer`)
}

interface ValueRecord {
  /** Tagged-JSON encoded value (see cacheValueCodec); doubles as a defensive copy. */
  encoded: string
  expiresAt?: number
  revision: number
}

export class InMemoryCacheAdapter implements CacheAdapter {
  // Synchronous map mutations are atomic within this adapter's event loop, so
  // tag generations are linearizable, but only within a single JS process.
  // Correctness-critical callers must compose this adapter with a shared
  // generation store (SharedGenerationCacheAdapter) to fence across instances.
  readonly capabilities = { tagGenerationConsistency: "linearizable" as const, coherenceScope: "process" as const, generationsDecideValidity: true }
  private readonly limits: Record<Namespace, number>
  private readonly maxBytes: number | undefined
  private readonly maxEntryBytes: number | undefined
  /** One LRU map per namespace, so one kind of entry can never evict another. */
  private readonly values = new Map<string, ValueRecord>()
  private readonly spaces: Record<Namespace, Map<string, ValueRecord>> = { page: this.values, rateLimit: new Map(), nonce: new Map() }
  private pageBytes = 0
  private nextRevision = 0
  private tags = new Map<string, Map<string, number>>()
  /** Reverse index: key -> tag keys it is a member of, so removals prune memberships. */
  private keyTags = new Map<string, Set<string>>()
  // Generations are the shared fence and must stay monotonic: clear() never
  // resets them. They grow with the number of distinct tags only.
  private generations = new Map<string, string>()
  private sweepCursor: Iterator<string> | undefined

  private readonly sweepBatch: number

  constructor(options: InMemoryCacheAdapterOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new ConfigurationError("InMemoryCacheAdapter maxEntries must be a positive safe integer")
    }
    assertPositiveOption(options.maxRateLimitEntries, "maxRateLimitEntries")
    assertPositiveOption(options.maxNonceEntries, "maxNonceEntries")
    assertPositiveOption(options.maxBytes, "maxBytes")
    assertPositiveOption(options.maxEntryBytes, "maxEntryBytes")
    this.limits = { page: maxEntries, rateLimit: options.maxRateLimitEntries ?? DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES, nonce: options.maxNonceEntries ?? DEFAULT_IN_MEMORY_CACHE_MAX_ENTRIES }
    this.sweepBatch = resolveIntegerSetting({ name: "InMemoryCacheAdapter sweepBatch", value: options.sweepBatch, defaultValue: DEFAULT_SWEEP_BATCH, min: 1, max: 10_000 })
    this.maxBytes = options.maxBytes
    this.maxEntryBytes = options.maxEntryBytes
  }

  private spaceOf(key: string): Map<string, ValueRecord> {
    return this.spaces[namespaceOf(key)]
  }

  private isExpired(record: { expiresAt?: number } | undefined, now = Date.now()): boolean {
    return record?.expiresAt !== undefined && record.expiresAt <= now
  }

  /** Removes a key together with every tag membership. */
  private removeKey(key: string, options: { keepTags?: boolean } = {}): boolean {
    const space = this.spaceOf(key)
    const previous = space.get(key)
    const existed = space.delete(key)
    if (previous && space === this.spaces.page) this.pageBytes -= previous.encoded.length
    if (options.keepTags) return existed
    const tagKeys = this.keyTags.get(key)
    if (tagKeys) {
      for (const tagKey of tagKeys) {
        const members = this.tags.get(tagKey)
        if (!members) continue
        members.delete(key)
        if (members.size === 0) this.tags.delete(tagKey)
      }
      this.keyTags.delete(key)
    }
    return existed
  }

  /** Bounded opportunistic expiry sweep; resumes where the previous one stopped. */
  private sweep(limit = this.sweepBatch): void {
    if (this.size() === 0) {
      this.sweepCursor = undefined
      return
    }
    const now = Date.now()
    let wrapped = false
    for (let inspected = 0; inspected < limit; inspected++) {
      this.sweepCursor ??= this.allKeys()
      const next = this.sweepCursor.next()
      if (next.done) {
        this.sweepCursor = undefined
        if (wrapped) return
        wrapped = true
        continue
      }
      if (this.isExpired(this.spaceOf(next.value).get(next.value), now)) this.removeKey(next.value)
    }
  }

  private size(): number {
    return this.spaces.page.size + this.spaces.rateLimit.size + this.spaces.nonce.size
  }

  private *allKeys(): Generator<string> {
    for (const space of Object.values(this.spaces)) yield* space.keys()
  }

  private live(key: string): ValueRecord | undefined {
    const record = this.spaceOf(key).get(key)
    if (!record) return undefined
    if (this.isExpired(record)) {
      this.removeKey(key)
      return undefined
    }
    return record
  }

  private touch(key: string, record: ValueRecord): void {
    const space = this.spaceOf(key)
    space.delete(key)
    space.set(key, record)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async get<T>(key: string): Promise<T | undefined> {
    this.sweep()
    const record = this.live(key)
    if (!record) return undefined
    this.touch(key, record)
    return decodeCacheValue<T>(JSON.parse(record.encoded))
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async set<T>(key: string, data: T, ttlMs?: number): Promise<void> {
    assertCacheTtl(ttlMs)
    const encoded = JSON.stringify(encodeCacheValue(data))
    this.sweep()
    if ((this.maxEntryBytes !== undefined && encoded.length > this.maxEntryBytes) || (this.maxBytes !== undefined && namespaceOf(key) === "page" && encoded.length > this.maxBytes)) {
      // Not stored, and the older value must not outlive the write that replaced it.
      this.removeKey(key)
      return
    }
    const revision = ++this.nextRevision
    const record: ValueRecord = ttlMs !== undefined ? { encoded, expiresAt: Date.now() + ttlMs, revision } : { encoded, revision }
    const space = this.spaceOf(key)
    const limit = this.limits[namespaceOf(key)]
    // The old value is released first so a rewrite never counts twice against the bounds.
    this.removeKey(key, { keepTags: true })
    if (space.size >= limit) this.sweep()
    while (space.size >= limit) {
      const oldest = space.keys().next()
      if (oldest.done) break
      this.removeKey(oldest.value)
    }
    if (space === this.spaces.page) {
      if (this.maxBytes !== undefined) {
        while (this.pageBytes + encoded.length > this.maxBytes) {
          const oldest = space.keys().next()
          if (oldest.done) break
          this.removeKey(oldest.value)
        }
      }
      this.pageBytes += encoded.length
    }
    space.set(key, record)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async delete(key: string): Promise<boolean> {
    this.sweep()
    const existed = this.live(key) !== undefined
    this.removeKey(key)
    return existed
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async has(key: string): Promise<boolean> {
    this.sweep()
    return this.live(key) !== undefined
  }

  /** Clears values and tag indexes. Tag generations are deliberately kept monotonic. */
  // eslint-disable-next-line @typescript-eslint/require-await
  async clear(): Promise<void> {
    for (const space of Object.values(this.spaces)) space.clear()
    this.pageBytes = 0
    this.tags.clear()
    this.keyTags.clear()
    this.sweepCursor = undefined
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async addToTag(tag: string, key: string): Promise<void> {
    this.sweep()
    const record = this.live(key)
    // Membership for an absent key has nothing to invalidate and would only grow.
    if (!record) return
    const tagKey = `${TAG_PREFIX}:${tag}`
    const keys = this.tags.get(tagKey) ?? new Map<string, number>()
    keys.set(key, record.revision)
    this.tags.set(tagKey, keys)
    const memberships = this.keyTags.get(key) ?? new Set<string>()
    memberships.add(tagKey)
    this.keyTags.set(key, memberships)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getTagKeys(tag: string): Promise<string[]> {
    this.sweep()
    const tagKey = `${TAG_PREFIX}:${tag}`
    return Array.from(this.tags.get(tagKey)?.keys() ?? []).filter((key) => this.live(key) !== undefined)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async deleteTag(tag: string): Promise<void> {
    const tagKey = `${TAG_PREFIX}:${tag}`
    const keys = this.tags.get(tagKey)
    this.tags.delete(tagKey)
    if (keys) {
      for (const [key, taggedRevision] of keys) {
        this.keyTags.get(key)?.delete(tagKey)
        if (taggedRevision === this.spaceOf(key).get(key)?.revision) this.removeKey(key)
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getTagGeneration(tag: string): Promise<string> {
    return this.generations.get(tag) ?? "0"
  }

  // A single map update is atomic within this adapter's event loop.
  // eslint-disable-next-line @typescript-eslint/require-await
  async advanceTagGeneration(tag: string): Promise<string> {
    const next = String(Number(this.generations.get(tag) ?? "0") + 1)
    this.generations.set(tag, next)
    return next
  }

}
