import { describe, expect, it } from "vitest"
import { CacheAdapterError, CacheService, type CacheAdapter } from "../cache"

/** A shared, linearizable adapter that counts every call and can answer generations in one batch. */
function backend(options: { batch?: boolean } = {}) {
  const values = new Map<string, unknown>()
  const generations = new Map<string, number>()
  const calls: string[] = []
  const adapter: CacheAdapter = {
    capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" },
    get: async (key) => { calls.push("get"); return values.get(key) as never },
    set: async (key, value) => { calls.push("set"); values.set(key, value) },
    delete: async (key) => { calls.push("delete"); return values.delete(key) },
    has: async (key) => values.has(key),
    clear: async () => values.clear(),
    addToTag: async () => { calls.push("addToTag") },
    getTagKeys: async () => [],
    deleteTag: async () => { calls.push("deleteTag") },
    getTagGeneration: async (tag) => { calls.push("gen"); return String(generations.get(tag) ?? 0) },
    advanceTagGeneration: async (tag) => { calls.push("advance"); generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
    ...(options.batch ? { getTagGenerations: async (tags: readonly string[]) => { calls.push("gens"); return tags.map((tag) => String(generations.get(tag) ?? 0)) } } : {}),
  }
  return { adapter, calls, generations }
}

describe("CacheService round trips", () => {
  it("asks for all generations in one call when the adapter can, and gets the same answers", async () => {
    const batched = backend({ batch: true })
    const single = backend()
    const tags = ["a", "b", "c"]
    for (const b of [batched, single]) {
      const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true })
      let runs = 0
      const resolver = async () => ++runs
      expect(await cache.getOrSet("k", resolver, tags)).toBe(1)
      expect(await cache.getOrSet("k", resolver, tags)).toBe(1)
      await cache.invalidateTags(["b"])
      expect(await cache.getOrSet("k", resolver, tags)).toBe(2)
    }
    expect(batched.calls.filter((call) => call === "gen")).toHaveLength(0)
    expect(single.calls.filter((call) => call === "gens")).toHaveLength(0)
    expect(batched.calls.filter((call) => call === "gens").length).toBeGreaterThan(0)
    // One statement per lookup instead of one per tag.
    expect(single.calls.filter((call) => call === "gen").length).toBe(3 * batched.calls.filter((call) => call === "gens").length)
  })

  it("refuses a batch answer of the wrong length (fail closed in critical mode)", async () => {
    const b = backend({ batch: true })
    b.adapter.getTagGenerations = async () => ["0"]
    await expect(new CacheService({ adapter: b.adapter, correctnessCritical: true }).getOrSet("k", async () => 1, ["a", "b"])).rejects.toBeInstanceOf(CacheAdapterError)
    b.adapter.getTagGenerations = (async () => "nope") as never
    await expect(new CacheService({ adapter: b.adapter, correctnessCritical: true }).getOrSet("k", async () => 1, ["a", "b"])).rejects.toBeInstanceOf(CacheAdapterError)
  })

  it("starts the nonce read together with the generation read", async () => {
    const order: string[] = []
    const b = backend()
    const get = b.adapter.get.bind(b.adapter)
    const gen = b.adapter.getTagGeneration!.bind(b.adapter)
    b.adapter.get = (async (key: string) => { order.push("nonce-start"); const value = await get(key); order.push("nonce-end"); return value }) as CacheAdapter["get"]
    b.adapter.getTagGeneration = async (tag) => { order.push("gen-start"); const value = await gen(tag); order.push("gen-end"); return value }
    await new CacheService({ adapter: b.adapter, correctnessCritical: true }).getOrSet("k", async () => undefined, ["a"])
    expect(order.slice(0, 2).sort()).toEqual(["gen-start", "nonce-start"])
  })

  it("writes no tag membership in critical mode, and does in best-effort mode", async () => {
    const critical = backend()
    await new CacheService({ adapter: critical.adapter, correctnessCritical: true }).getOrSet("k", async () => 1, ["a", "b"])
    expect(critical.calls).not.toContain("addToTag")
    const best = backend()
    await new CacheService({ adapter: best.adapter }).getOrSet("k", async () => 1, ["a", "b"])
    expect(best.calls.filter((call) => call === "addToTag")).toHaveLength(2)
  })

  it("a failing addToTag never fails a best-effort fill", async () => {
    const b = backend()
    b.adapter.addToTag = async () => { throw new Error("down") }
    const cache = new CacheService({ adapter: b.adapter })
    expect(await cache.getOrSet("k", async () => 7, ["a", "b"])).toBe(7)
  })

  it("re-reads generations after a hit by default and skips that read with recheckOnHit: false", async () => {
    const countGens = async (recheckOnHit: boolean | undefined) => {
      const b = backend()
      const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true, ...(recheckOnHit === undefined ? {} : { recheckOnHit }) })
      await cache.getOrSet("k", async () => 1, ["a"])
      b.calls.length = 0
      expect(await cache.getOrSet("k", async () => 2, ["a"])).toBe(1)
      return b.calls.filter((call) => call === "gen").length
    }
    expect(await countGens(undefined)).toBe(2)
    expect(await countGens(true)).toBe(2)
    expect(await countGens(false)).toBe(1)
  })

  it("never serves a value from before an invalidation, with or without the recheck", async () => {
    for (const recheckOnHit of [true, false]) {
      const b = backend()
      const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true, recheckOnHit })
      expect(await cache.getOrSet("k", async () => "old", ["a"])).toBe("old")
      await cache.invalidateTags(["a"])
      expect(await cache.getOrSet("k", async () => "new", ["a"])).toBe("new")
    }
  })

  it("advances every tag even when one advance fails, then reports the failure", async () => {
    const b = backend()
    const advance = b.adapter.advanceTagGeneration!.bind(b.adapter)
    b.adapter.advanceTagGeneration = async (tag) => { if (tag === "bad") throw new Error("down"); return advance(tag) }
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true })
    await expect(cache.invalidateTags(["a", "bad", "c"])).rejects.toBeInstanceOf(CacheAdapterError)
    expect([...b.generations.keys()].sort()).toEqual(["a", "c"])
  })

  it("advances tags concurrently", async () => {
    const b = backend()
    let inFlight = 0
    let peak = 0
    const advance = b.adapter.advanceTagGeneration!.bind(b.adapter)
    b.adapter.advanceTagGeneration = async (tag) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((resolve) => setTimeout(resolve, 5)); inFlight--; return advance(tag) }
    await new CacheService({ adapter: b.adapter, correctnessCritical: true }).invalidateTags(["a", "b", "c"])
    expect(peak).toBe(3)
  })
})

describe("generationsDecideValidity", () => {
  function declared() {
    const b = backend()
    return { ...b, adapter: { ...b.adapter, capabilities: { ...b.adapter.capabilities, generationsDecideValidity: true } } as CacheAdapter }
  }

  it("writes no membership and still deletes what was listed on invalidation", async () => {
    const b = declared()
    const cache = new CacheService({ adapter: b.adapter })
    await cache.getOrSet("k", async () => 1, ["a"])
    await cache.invalidateTag("a")
    expect(b.calls).not.toContain("addToTag")
    expect(b.calls).toContain("deleteTag")
  })

  it("is ignored by an adapter without both generation methods", async () => {
    for (const missing of ["getTagGeneration", "advanceTagGeneration"] as const) {
      const b = declared()
      delete b.adapter[missing]
      const cache = new CacheService({ adapter: b.adapter })
      await cache.getOrSet("k", async () => 1, ["a"])
      expect(b.calls).toContain("addToTag")
      await expect(cache.invalidateTag("a")).resolves.toBeUndefined()
    }
  })

  it("lists an entry stored while generations could not be read", async () => {
    const b = declared()
    b.adapter.getTagGeneration = async () => { throw new Error("down") }
    await new CacheService({ adapter: b.adapter }).getOrSet("k", async () => 1, ["a"])
    expect(b.calls).toContain("addToTag")
  })

  it("reports a failed advance, with its cause, after deleting what was listed", async () => {
    const b = declared()
    const down = new Error("down")
    b.adapter.advanceTagGeneration = async () => { throw down }
    const failure = await new CacheService({ adapter: b.adapter }).invalidateTag("a").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CacheAdapterError)
    expect(failure).toMatchObject({ operation: "advanceTagGeneration", cause: down })
    expect(b.calls).toContain("deleteTag")
  })

  it("keeps a failed advance best effort on an adapter that does not declare it", async () => {
    const b = backend()
    b.adapter.advanceTagGeneration = async () => { throw new Error("down") }
    await expect(new CacheService({ adapter: b.adapter }).invalidateTag("a")).resolves.toBeUndefined()
  })

  it.each([[60_000, 1_200_000], [600_000, 6_000_000], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]])("keeps the nonce ten lifetimes of a %i ms value", async (ttl, nonceTtl) => {
    const b = backend()
    const ttls: (number | undefined)[] = []
    b.adapter.set = async (_key, _value, ttlMs) => { ttls.push(ttlMs) }
    await new CacheService({ adapter: b.adapter }).getOrSet("k", async () => 1, ["a"], ttl)
    expect(ttls).toEqual([nonceTtl, ttl])
  })
})
