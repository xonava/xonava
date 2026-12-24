import { CacheAdapterError, type CacheAdapter } from "@xonava/core/cache"
import { resolveIntegerSetting } from "../drizzle-shared/integerSetting"
import { ValidationError } from "@xonava/core/domain"
import { assertCacheTtl, decodeCacheValue, encodeCacheValue } from "./cacheValueCodec"

declare class KVNamespace {
  get(key: string): Promise<string | null>
  get<T = unknown>(key: string, options: { type: "json" }): Promise<T | null>
  put(key: string, value: string | ArrayBuffer | ReadableStream, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[]
    list_complete: boolean
    cursor?: string
  }>
}

const TAG_PREFIX = "__tag__"
const CACHE_NS_PREFIX = "__cache__:"
/**
 * Tag generation counters live outside the cache namespace, so no cache key
 * (including CacheService's tagged storage keys `__generation__:"<gen>":<key>`)
 * can overwrite a counter and clear() can delete every cached value without
 * touching the counters.
 */
const GENERATION_NS_PREFIX = "__cachegen__:"
const REVISION_PREFIX = "__revision__:"
/** Cloudflare KV rejects an expirationTtl below 60 seconds. */
export const KV_MIN_EXPIRATION_TTL_SECONDS = 60
/** Default upper bound on members kept per KV tag list; the oldest members are dropped first. */
export const KV_MAX_TAG_MEMBERS = 1_000

export interface KvCacheAdapterOptions {
  /** Members kept per tag list (default {@link KV_MAX_TAG_MEMBERS}, 1 to 100 000). A longer list invalidates more entries by tag and makes each fill write a larger list. */
  maxTagMembers?: number
}
const ENVELOPE_MARKER = "$cacheEnvelope"

/**
 * Stored payload. `e` is the logical expiry (epoch ms) enforced on read, since
 * KV's own expirationTtl has a 60s floor and only bounds storage lifetime.
 */
interface Envelope {
  [ENVELOPE_MARKER]: 1
  v: unknown
  e?: number
  /**
   * Version of this write, so a tag list can tell whether the value was rewritten since it was tagged. It lives in the
   * value (0.11 kept it under a second `__revision__:` key). Absent in entries written by 0.11.
   */
  r?: string
}

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as Record<string, unknown>)[ENVELOPE_MARKER] === 1
}

function cacheKey(raw: string): string {
  return `${CACHE_NS_PREFIX}${raw}`
}

function generationKey(tag: string): string {
  return `${GENERATION_NS_PREFIX}${tag}`
}

/** The key 0.11 wrote next to every value. Nothing writes it now; it is only removed, and still reserved. */
function revisionKey(raw: string): string {
  return cacheKey(`${REVISION_PREFIX}${raw}`)
}

/**
 * Caller keys share the `__cache__:` namespace with tag lists (`__tag__:`),
 * and revisions (`__revision__:`), so a raw key spelled like one could read or
 * overwrite bookkeeping; such keys are rejected.
 */
function assertCallerKey(key: string): void {
  if (typeof key !== "string") return
  const reserved = key.startsWith(`${TAG_PREFIX}:`)
    || key.startsWith(REVISION_PREFIX)
  if (reserved) throw new ValidationError("Cache key collides with a reserved internal key prefix")
}

function logicalKey(key: string): string {
  return key.startsWith(CACHE_NS_PREFIX) ? key.slice(CACHE_NS_PREFIX.length) : key
}

type TagMember = {
  key: string
  /**
   * Always empty when written now: 0.11 deletes such a member unconditionally, which is what keeps it able to
   * invalidate an entry that has no `__revision__:` key. A non-empty one was written by 0.11.
   */
  revision: string
  /** The {@link Envelope.r} the value had when it was tagged. */
  r?: string
}

export class KvCacheAdapter implements CacheAdapter {
  // The KV payload is shared across instances; only the tag-generation
  // semantics are eventual. Correctness-critical callers must compose this
  // adapter with a shared generation store (SharedGenerationCacheAdapter).
  readonly capabilities = { tagGenerationConsistency: "eventual" as const, coherenceScope: "shared" as const }
  private kv: KVNamespace

  private readonly maxTagMembers: number

  constructor(kv: KVNamespace, options: KvCacheAdapterOptions = {}) {
    this.kv = kv
    this.maxTagMembers = resolveIntegerSetting({ name: "KvCacheAdapter maxTagMembers", value: options.maxTagMembers, defaultValue: KV_MAX_TAG_MEMBERS, min: 1, max: 100_000 })
  }

  private failure(operation: string, error: unknown): CacheAdapterError {
    return new CacheAdapterError(`kv.${operation}`, { cause: error })
  }

  /** Reads the stored payload, treating logically expired envelopes as misses. */
  private async readLive(key: string): Promise<{ value: unknown } | undefined> {
    const stored = await this.kv.get<unknown>(cacheKey(key), { type: "json" })
    if (stored === null) return undefined
    if (!isEnvelope(stored)) return { value: stored } // a plain JSON value not written by this adapter
    // No delete here: every entry with a logical expiry also has KV's expirationTtl, and this read may be an edge's
    // stale copy of a key that already holds a newer value.
    if (stored.e !== undefined && stored.e <= Date.now()) return undefined
    return { value: decodeCacheValue(stored.v) }
  }

  async get<T>(key: string): Promise<T | undefined> {
    assertCallerKey(key)
    try {
      const live = await this.readLive(key)
      return live ? (live.value as T) : undefined
    } catch (error) {
      throw this.failure("get", error)
    }
  }

  async set<T>(key: string, data: T, ttlMs?: number): Promise<void> {
    // Validation errors are caller configuration faults, not adapter failures.
    assertCallerKey(key)
    assertCacheTtl(ttlMs)
    const envelope: Envelope = { [ENVELOPE_MARKER]: 1, v: encodeCacheValue(data), r: crypto.randomUUID() }
    if (ttlMs !== undefined) envelope.e = Date.now() + ttlMs
    const options = ttlMs !== undefined
      ? { expirationTtl: Math.max(KV_MIN_EXPIRATION_TTL_SECONDS, Math.ceil(ttlMs / 1000)) }
      : undefined
    try {
      await this.kv.put(cacheKey(key), JSON.stringify(envelope), options)
    } catch (error) {
      throw this.failure("set", error)
    }
  }

  async delete(key: string): Promise<boolean> {
    assertCallerKey(key)
    try {
      const stored = await this.kv.get<unknown>(cacheKey(key), { type: "json" })
      const existed = stored !== null && !(isEnvelope(stored) && stored.e !== undefined && stored.e <= Date.now())
      // Unconditional: a read that found nothing may be stale.
      await this.kv.delete(cacheKey(key))
      // A 0.11 entry without a TTL has a revision key without one; with a TTL it expires on its own.
      if (isEnvelope(stored) && stored.r === undefined && stored.e === undefined) await this.kv.delete(revisionKey(key))
      return existed
    } catch (error) {
      throw this.failure("delete", error)
    }
  }

  async has(key: string): Promise<boolean> {
    assertCallerKey(key)
    try {
      return (await this.readLive(key)) !== undefined
    } catch (error) {
      throw this.failure("has", error)
    }
  }

  /**
   * Deletes every cached value (tagged or not), revision and tag list. Tag
   * generation counters live outside the cache namespace and are kept: they
   * must stay monotonic so a resolver started before an invalidate+clear
   * cannot later look fresh.
   */
  async clear(): Promise<void> {
    try {
      let cursor: string | undefined
      do {
        const list = await this.kv.list(cursor ? { cursor, prefix: CACHE_NS_PREFIX } : { prefix: CACHE_NS_PREFIX })
        for (const k of list.keys) {
          await this.kv.delete(k.name)
        }
        cursor = list.list_complete ? undefined : list.cursor
      } while (cursor)
    } catch (error) {
      throw this.failure("clear", error)
    }
  }

  // Tag membership is a best-effort hint, never a correctness boundary.
  // Correctness-critical invalidation is generation-fenced
  // (advanceTagGeneration), which the CacheService uses exclusively for
  // correctness-critical mode; the membership list below may be lossy under
  // concurrent writers and must never be relied on for security. It is kept
  // for this adapter because its generations are only eventual and their
  // advance can be refused (KV allows one write per key and second). Lists are
  // deduped per key and capped at KV_MAX_TAG_MEMBERS, dropping the oldest
  // members, so deleteTag on a large tag is best-effort.
  async addToTag(tag: string, key: string): Promise<void> {
    assertCallerKey(key)
    try {
      const tagKey = cacheKey(`${TAG_PREFIX}:${tag}`)
      const [existing, stored] = await Promise.all([
        this.kv.get<Array<string | TagMember>>(tagKey, { type: "json" }),
        this.kv.get<unknown>(cacheKey(key), { type: "json" }),
      ])
      const canonicalKey = cacheKey(key)
      const members = (existing ?? []).map((member) => typeof member === "string" ? { key: cacheKey(member), revision: "" } : member)
      const version = isEnvelope(stored) ? stored.r : undefined
      // Skip only when this very write of the value is already listed. A list that merely holds the key may be an
      // edge's copy from before a deleteTag, and skipping then would leave the new value out of the real list.
      if (version !== undefined && members.some((member) => member.key === canonicalKey && member.revision === "" && member.r === version)) return
      const next: TagMember[] = members.filter((member) => member.key !== canonicalKey)
      next.push(version === undefined ? { key: canonicalKey, revision: "" } : { key: canonicalKey, revision: "", r: version })
      await this.kv.put(tagKey, JSON.stringify(next.slice(-this.maxTagMembers)))
    } catch (error) {
      throw this.failure("addToTag", error)
    }
  }

  async getTagKeys(tag: string): Promise<string[]> {
    try {
      const tagKey = cacheKey(`${TAG_PREFIX}:${tag}`)
      const members = await this.kv.get<Array<string | TagMember>>(tagKey, { type: "json" })
      return (members ?? []).map((member) => logicalKey(typeof member === "string" ? member : member.key))
    } catch (error) {
      throw this.failure("getTagKeys", error)
    }
  }

  /** Deletes the listed values, except one that shows it was rewritten since it was tagged. */
  async deleteTag(tag: string): Promise<void> {
    try {
      const tagKey = cacheKey(`${TAG_PREFIX}:${tag}`)
      const members = await this.kv.get<Array<string | TagMember>>(tagKey, { type: "json" })
      if (!members) return
      for (const member of members) {
        const tagged = typeof member === "string" ? { key: cacheKey(member), revision: "" } : member
        if (tagged.r !== undefined) {
          const stored = await this.kv.get<unknown>(tagged.key, { type: "json" })
          if (isEnvelope(stored) && stored.r !== undefined && stored.r !== tagged.r) continue
        }
        await this.kv.delete(tagged.key)
        // Written by 0.11, whose revision key may have no TTL.
        if (tagged.revision !== "") await this.kv.delete(revisionKey(logicalKey(tagged.key)))
      }
      await this.kv.delete(tagKey)
    } catch (error) {
      throw this.failure("deleteTag", error)
    }
  }

  async getTagGeneration(tag: string): Promise<string> {
    try {
      const value = await this.kv.get<unknown>(generationKey(tag), { type: "json" })
      return typeof value === "string" ? value : "0"
    } catch (error) {
      throw this.failure("getTagGeneration", error)
    }
  }

  async advanceTagGeneration(tag: string): Promise<string> {
    // KV writes are not linearizable across readers, so this adapter is never
    // suitable for correctness-critical cache reads.
    try {
      const generation = `${Date.now()}:${crypto.randomUUID()}`
      await this.kv.put(generationKey(tag), JSON.stringify(generation))
      return generation
    } catch (error) {
      throw this.failure("advanceTagGeneration", error)
    }
  }

}
