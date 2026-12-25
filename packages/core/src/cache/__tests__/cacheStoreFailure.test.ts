import { describe, expect, it, vi } from "vitest"
import { CacheService, type CacheAdapter } from "../cache"

/** A backend that keeps values in a map and refuses the writes `refuses` picks, as one that is down or over its size limit does. */
function backend(refuses: (key: string) => boolean, landsAnyway = false) {
  const values = new Map<string, unknown>()
  const generations = new Map<string, number>()
  const listed: string[] = []
  const adapter: CacheAdapter = {
    capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" },
    get: async <T>(key: string) => values.get(key) as T | undefined,
    set: async (key, data) => {
      if (!refuses(key) || landsAnyway) values.set(key, data)
      if (refuses(key)) throw new Error("backend refused the write")
    },
    delete: vi.fn(async (key: string) => values.delete(key)),
    has: async (key) => values.has(key),
    clear: async () => values.clear(),
    addToTag: async (_tag, key) => { listed.push(key) },
    getTagKeys: async () => [],
    deleteTag: async () => undefined,
    getTagGeneration: async (tag) => String(generations.get(tag) ?? 0),
    advanceTagGeneration: async (tag) => { generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  return { adapter, values, listed }
}
const isNonce = (key: string) => key.startsWith("__generation__:\"nonce\":")
const everyWrite = () => true

describe.each([{ correctnessCritical: true }, { correctnessCritical: false }])("a value that cannot be stored (critical: $correctnessCritical)", ({ correctnessCritical }) => {
  it.each([
    { name: "the value", refuses: (key: string) => !isNonce(key), tags: ["rows"] },
    { name: "the key marker", refuses: isNonce, tags: ["rows"] },
    { name: "an untagged value", refuses: everyWrite, tags: [] as string[] },
  ])("is returned, reported and read again next time when the backend refuses $name", async ({ refuses, tags }) => {
    const onError = vi.fn()
    const cache = new CacheService({ adapter: backend(refuses).adapter, correctnessCritical, telemetry: { onError } })
    const resolver = vi.fn(async () => "fresh")
    await expect(cache.getOrSet("k", resolver, tags)).resolves.toBe("fresh")
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ operation: "set" }))
    await expect(cache.getOrSet("k", resolver, tags)).resolves.toBe("fresh")
    expect(resolver).toHaveBeenCalledTimes(2)
  })

  it("stores nothing under a marker the backend refused", async () => {
    const { adapter, values } = backend(isNonce)
    await new CacheService({ adapter, correctnessCritical }).getOrSet("k", async () => "fresh", ["rows"])
    expect(values.size).toBe(0)
  })

  it("does not serve a refused write that landed anyway once its tag is invalidated or its key deleted", async () => {
    const { adapter } = backend(everyWrite, true)
    const cache = new CacheService({ adapter, correctnessCritical })
    await cache.getOrSet("k", async () => "one", ["rows"])
    await cache.invalidateTag("rows")
    await expect(cache.getOrSet("k", async () => "two", ["rows"])).resolves.toBe("two")
    await cache.delete("k")
    await expect(cache.getOrSet("k", async () => "three", ["rows"])).resolves.toBe("three")
  })
})

describe("what still fails", () => {
  it("removes a refused write that a delete overtook, and fails when it cannot", async () => {
    const { adapter, values } = backend(everyWrite, true)
    const cache = new CacheService({ adapter, correctnessCritical: true })
    const set = adapter.set.bind(adapter)
    adapter.set = async (key, data) => { await cache.delete("k"); return set(key, data) }
    await expect(cache.getOrSet("k", async () => "old")).resolves.toBe("old")
    expect(values.size).toBe(0)
    let deletes = 0
    adapter.delete = async () => { deletes += 1; if (deletes > 2) throw new Error("cannot delete"); return true }
    await expect(cache.getOrSet("k", async () => "old")).rejects.toThrow("cannot delete")
  })

  it("a direct set on a correctness-critical cache", async () => {
    await expect(new CacheService({ adapter: backend(everyWrite).adapter, correctnessCritical: true }).set("k", 1)).rejects.toThrow("backend refused the write")
  })
})
