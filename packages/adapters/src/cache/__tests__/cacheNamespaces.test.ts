import { describe, expect, it } from "vitest"
import { buildKey, CacheService, type CacheAdapter } from "@xonava/core/cache"
import { InMemoryCacheAdapter } from "../inMemoryCacheAdapter"
import { applicationCacheService } from "../applicationCacheService"
import { SharedGenerationCacheAdapter } from "../sharedGenerationCacheAdapter"

const rateKey = (n: number) => buildKey("rate", `ip-${n}`, "bucket")

describe("in-memory cache namespaces and byte bounds", () => {
  it("a flood of rate-limit buckets never evicts a cached page", async () => {
    const cache = new InMemoryCacheAdapter({ maxEntries: 2, maxRateLimitEntries: 3 })
    await cache.set("page-1", { rows: 1 })
    await cache.set("page-2", { rows: 2 })
    for (let n = 0; n < 50; n++) await cache.set(rateKey(n), { count: n })
    expect(await cache.get("page-1")).toEqual({ rows: 1 })
    expect(await cache.get("page-2")).toEqual({ rows: 2 })
    expect(await cache.has(rateKey(49))).toBe(true)
    expect(await cache.has(rateKey(46))).toBe(false)
    expect(await cache.has(rateKey(47))).toBe(true)
  })

  it("a flood of pages never evicts a rate-limit bucket", async () => {
    const cache = new InMemoryCacheAdapter({ maxEntries: 2 })
    await cache.set(rateKey(1), { count: 1 })
    for (let n = 0; n < 10; n++) await cache.set(`page-${n}`, n)
    expect(await cache.get(rateKey(1))).toEqual({ count: 1 })
  })

  it("nonces have their own bound, and an evicted nonce only turns a hit into a miss", async () => {
    const cache = new InMemoryCacheAdapter({ maxNonceEntries: 1 })
    const service = new CacheService({ adapter: Object.assign(cache, { capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" } }) as CacheAdapter, correctnessCritical: true })
    let runs = 0
    await service.getOrSet("a", async () => ++runs, ["t"])
    await service.getOrSet("b", async () => ++runs, ["t"])
    expect(await service.getOrSet("b", async () => ++runs, ["t"])).toBe(2)
    expect(await service.getOrSet("a", async () => ++runs, ["t"])).toBe(3)
  })

  it("bounds the pages by bytes, evicting the least recently used", async () => {
    const cache = new InMemoryCacheAdapter({ maxBytes: 100 })
    const big = "x".repeat(40)
    await cache.set("a", big)
    await cache.set("b", big)
    await cache.get("a")
    await cache.set("c", big)
    expect(await cache.has("a")).toBe(true)
    expect(await cache.has("b")).toBe(false)
    expect(await cache.has("c")).toBe(true)
    // Rewriting a key does not count its old bytes twice.
    for (let i = 0; i < 10; i++) await cache.set("a", big)
    expect(await cache.has("c")).toBe(true)
    await cache.delete("a"); await cache.delete("c")
    await cache.set("d", big); await cache.set("e", big)
    expect(await cache.has("d")).toBe(true)
    await cache.clear()
    await cache.set("f", big); await cache.set("g", big)
    expect(await cache.has("f")).toBe(true)
  })

  it("does not store a value over maxEntryBytes and drops the older value under its key", async () => {
    const cache = new InMemoryCacheAdapter({ maxEntryBytes: 20 })
    await cache.set("k", "small")
    await cache.set("k", "y".repeat(50))
    expect(await cache.has("k")).toBe(false)
    const bounded = new InMemoryCacheAdapter({ maxBytes: 20 })
    await bounded.set("k", "y".repeat(50))
    expect(await bounded.has("k")).toBe(false)
  })

  it("rejects non-positive bounds", () => {
    for (const option of ["maxRateLimitEntries", "maxNonceEntries", "maxBytes", "maxEntryBytes"] as const) {
      expect(() => new InMemoryCacheAdapter({ [option]: 0 })).toThrow(option)
      expect(() => new InMemoryCacheAdapter({ [option]: 1.5 })).toThrow(option)
    }
  })
})

describe("applicationCacheService", () => {
  it("is one service per adapter and mode", () => {
    const a = new InMemoryCacheAdapter()
    const b = new InMemoryCacheAdapter()
    ;(a as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
    expect(applicationCacheService(a, true)).toBe(applicationCacheService(a, true))
    expect(applicationCacheService(a, false)).toBe(applicationCacheService(a, false))
    expect(applicationCacheService(a, true)).not.toBe(applicationCacheService(a, false))
    expect(applicationCacheService(a, false)).not.toBe(applicationCacheService(b, false))
  })

  it("coalesces concurrent misses of one key into one resolver call", async () => {
    const adapter = new InMemoryCacheAdapter()
    let runs = 0
    const resolver = async () => { runs++; await new Promise((resolve) => setTimeout(resolve, 10)); return "v" }
    const results = await Promise.all(Array.from({ length: 20 }, () => applicationCacheService(adapter, false).getOrSet("k", resolver)))
    expect(results).toEqual(Array(20).fill("v"))
    expect(runs).toBe(1)
  })
})

describe("SharedGenerationCacheAdapter batch read", () => {
  const payload = new InMemoryCacheAdapter()
  it("uses the store's batch read when it has one", async () => {
    let batches = 0
    const adapter = new SharedGenerationCacheAdapter({ payload, generations: { getTagGeneration: async () => "9", advanceTagGeneration: async () => "1", getTagGenerations: async (tags) => { batches++; return tags.map(() => "5") } } })
    expect(await adapter.getTagGenerations(["a", "b"])).toEqual(["5", "5"])
    expect(batches).toBe(1)
  })
  it("falls back to one read per tag", async () => {
    const adapter = new SharedGenerationCacheAdapter({ payload, generations: { getTagGeneration: async (tag) => `g-${tag}`, advanceTagGeneration: async () => "1" } })
    expect(await adapter.getTagGenerations(["a", "b"])).toEqual(["g-a", "g-b"])
  })
})
