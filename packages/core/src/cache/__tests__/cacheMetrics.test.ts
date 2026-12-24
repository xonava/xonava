import { describe, expect, it } from "vitest"
import { CacheService, type CacheAdapter } from "../cache"

function setup(options: { failReads?: boolean; generations?: boolean } = {}) {
  const entries = new Map<string, unknown>()
  const generations = new Map<string, number>()
  const results: string[] = []
  const plain: CacheAdapter = {
    get: async <T>(key: string) => { if (options.failReads) throw new Error("down"); return entries.get(key) as T | undefined },
    set: async (key, value) => { entries.set(key, value) },
    delete: async (key) => entries.delete(key),
    has: async (key) => entries.has(key),
    clear: async () => { entries.clear() },
    addToTag: async () => undefined,
    getTagKeys: async () => [],
    deleteTag: async () => undefined,
  }
  const adapter: CacheAdapter = !options.generations ? plain : {
    ...plain,
    getTagGeneration: async (tag) => String(generations.get(tag) ?? 0),
    advanceTagGeneration: async (tag) => { generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  const metrics = { record: (metric: { name: string }, _value: number, labels: Record<string, string>) => { if (metric.name === "xonava.cache.lookups") results.push(labels["xonava.cache.result"]!) } }
  return { results, generations, cache: new CacheService({ adapter, metrics }) }
}

describe("cache lookup metrics", () => {
  it("counts a miss, then a hit, for get and getOrSet", async () => {
    const { cache, results } = setup()
    await cache.getOrSet("k", async () => 1)
    await cache.getOrSet("k", async () => 2)
    await cache.get("k")
    await cache.get("other")
    expect(results).toEqual(["miss", "hit", "hit", "miss"])
  })

  it("counts an unreadable backend as a bypass", async () => {
    const { cache, results } = setup({ failReads: true })
    await expect(cache.getOrSet("k", async () => 1)).resolves.toBe(1)
    await cache.get("k")
    expect(results).toEqual(["bypass", "bypass"])
  })

  it("counts an entry invalidated while it was read as stale", async () => {
    const { cache, results, generations } = setup({ generations: true })
    await cache.getOrSet("k", async () => 1, ["t"])
    let reads = 0
    const original = generations.get.bind(generations)
    // The generation moves between the entry read and the recheck.
    generations.get = (tag: string) => (++reads === 2 ? 1 : original(tag))
    await cache.getOrSet("k", async () => 2, ["t"])
    expect(results).toEqual(["miss", "stale"])
  })
})
