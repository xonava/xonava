import { describe, expect, it, vi } from "vitest"
import { CacheService, type CacheAdapter } from "../cache"

const isNonce = (key: string) => key.startsWith("__generation__:\"nonce\":")
const isPayload = (key: string) => !isNonce(key)
const never = () => false

/** One backend that several instances share. `unreadable` picks the keys whose reads fail at that moment. */
function backend() {
  const values = new Map<string, unknown>()
  const generations = new Map<string, number>()
  const state = { unreadable: never as (key: string) => boolean, generationsDown: false }
  const writes = { set: [] as { key: string; ttlMs: number | undefined }[], listed: 0 }
  const adapter: CacheAdapter = {
    capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" },
    get: async <T>(key: string) => { if (state.unreadable(key)) throw new Error("cannot read"); return values.get(key) as T | undefined },
    set: async (key, data, ttlMs) => { writes.set.push({ key, ttlMs }); values.set(key, data) },
    delete: async (key) => values.delete(key),
    has: async (key) => { if (state.unreadable(key)) throw new Error("cannot read"); return values.has(key) },
    clear: async () => values.clear(),
    addToTag: async () => { writes.listed++ },
    getTagKeys: async () => [],
    deleteTag: async () => undefined,
    getTagGeneration: async (tag) => { if (state.generationsDown) throw new Error("generation down"); return String(generations.get(tag) ?? 0) },
    advanceTagGeneration: async (tag) => { if (state.generationsDown) throw new Error("generation down"); generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  return { adapter, values, state, writes }
}

describe.each([{ correctnessCritical: true }, { correctnessCritical: false }])("a stored answer that cannot be read (critical: $correctnessCritical)", ({ correctnessCritical }) => {
  it.each([
    { name: "the value", unreadable: isPayload, tags: ["rows"] },
    { name: "the key nonce", unreadable: isNonce, tags: ["rows"] },
    { name: "an untagged value", unreadable: isPayload, tags: [] as string[] },
  ])("is resolved again and reported when the backend cannot read $name", async ({ unreadable, tags }) => {
    const b = backend()
    const onError = vi.fn()
    const results: unknown[] = []
    const metrics = { record: (_metric: unknown, _value: number, labels: Record<string, string>) => { results.push(labels["xonava.cache.result"]) } }
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical, telemetry: { onError }, metrics })
    await cache.getOrSet("k", async () => "stored", tags)
    b.state.unreadable = unreadable
    await expect(cache.getOrSet("k", async () => "fresh", tags)).resolves.toBe("fresh")
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ operation: "get" }))
    expect(results).toEqual(["miss", "bypass"])
  })

  it("replaces a value that could not be read, and serves the new one afterwards", async () => {
    const b = backend()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical })
    await cache.getOrSet("k", async () => "stored", ["rows"])
    b.state.unreadable = isPayload
    await cache.getOrSet("k", async () => "fresh", ["rows"])
    b.state.unreadable = never
    await expect(cache.getOrSet("k", async () => "unused", ["rows"])).resolves.toBe("fresh")
  })

  it("stores nothing while the nonce cannot be read, at the start or before the write", async () => {
    const b = backend()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical })
    b.state.unreadable = isNonce
    // Readable again by the time of the write: the start is what counts.
    await cache.getOrSet("k", async () => { b.state.unreadable = never; return "fresh" }, ["rows"])
    expect(b.writes).toEqual({ set: [], listed: 0 })
    await cache.getOrSet("k", async () => { b.state.unreadable = isNonce; return "fresh" }, ["rows"])
    expect(b.writes).toEqual({ set: [], listed: 0 })
  })

  it.each([
    { name: "delete", retire: (other: CacheService) => other.delete("k") },
    { name: "set", retire: (other: CacheService) => other.set("k", "set elsewhere") },
    { name: "invalidateTag", retire: (other: CacheService) => other.invalidateTag("rows") },
  ])("never serves a value that another instance's $name retired while the nonce could not be read", async ({ retire }) => {
    const b = backend()
    const [one, two] = [0, 1].map(() => new CacheService({ adapter: b.adapter, correctnessCritical })) as [CacheService, CacheService]
    await one.getOrSet("k", async () => "stored", ["rows"])
    b.state.unreadable = isNonce
    const old = one.getOrSet("k", async () => {
      // The value was read; now the row changes and the other instance retires the key. The nonce is gone afterwards.
      await retire(two)
      b.state.unreadable = never
      return "old"
    }, ["rows"])
    await expect(old).resolves.toBe("old")
    for (const cache of [one, two]) await expect(cache.getOrSet("k", async () => "new", ["rows"])).resolves.toBe("new")
  })

  it("a delete in the same instance is not undone by a lookup whose nonce could not be read", async () => {
    const b = backend()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical })
    b.state.unreadable = isNonce
    await cache.getOrSet("k", async () => { await cache.delete("k"); b.state.unreadable = never; return "old" }, ["rows"])
    await expect(cache.getOrSet("k", async () => "new", ["rows"])).resolves.toBe("new")
  })

  it.each([42, "", "x".repeat(65)])("replaces a stored nonce that is none: %s", async (malformed) => {
    const b = backend()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical })
    await cache.getOrSet("k", async () => "stored", ["rows"])
    const nonceKey = [...b.values.keys()].find(isNonce)!
    b.values.set(nonceKey, malformed)
    await expect(cache.getOrSet("k", async () => "fresh", ["rows"])).resolves.toBe("fresh")
    expect(b.values.get(nonceKey)).toMatch(/^[0-9a-f-]{36}$/)
    await expect(cache.getOrSet("k", async () => "unused", ["rows"])).resolves.toBe("fresh")
  })

  it("callers that share the lookup get its value", async () => {
    const b = backend()
    b.state.unreadable = isNonce
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical })
    const resolver = vi.fn(async () => "fresh")
    await expect(Promise.all([cache.getOrSet("k", resolver, ["rows"]), cache.getOrSet("k", resolver, ["rows"])])).resolves.toEqual(["fresh", "fresh"])
    expect(resolver).toHaveBeenCalledTimes(1)
  })
})

describe("what still fails in a correctness-critical cache", () => {
  it("a tag generation that cannot be read, checked or advanced", async () => {
    const b = backend()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true })
    const resolver = vi.fn(async () => "fresh")
    b.state.generationsDown = true
    await expect(cache.getOrSet("k", resolver, ["rows"])).rejects.toThrow("generation down")
    expect(resolver).not.toHaveBeenCalled()
    await expect(cache.invalidateTag("rows")).rejects.toThrow("advanceTagGeneration")
    b.state.generationsDown = false
    await expect(cache.getOrSet("k", async () => { b.state.generationsDown = true; return "fresh" }, ["rows"])).rejects.toThrow("generation down")
    b.state.generationsDown = false
    await cache.getOrSet("k", resolver, ["rows"])
    // The hit is read, then its generation cannot be checked.
    const get = b.adapter.get.bind(b.adapter)
    b.adapter.get = async (key) => { const value = await get(key); if (isPayload(key)) b.state.generationsDown = true; return value as never }
    await expect(cache.getOrSet("k", resolver, ["rows"])).rejects.toThrow("generation down")
  })

  it("get and has called directly", async () => {
    const b = backend()
    b.state.unreadable = () => true
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical: true })
    await expect(cache.get("k")).rejects.toThrow("cannot read")
    await expect(cache.has("k")).rejects.toThrow("cannot read")
  })
})

describe("the settings of one call", () => {
  it.each([{ correctnessCritical: true, tags: ["rows"] }, { correctnessCritical: false, tags: ["rows"] }, { correctnessCritical: true, tags: [] }])("returns a value over maxEntryBytes and writes nothing for it (%o)", async ({ correctnessCritical, tags }) => {
    const b = backend()
    const onError = vi.fn()
    const cache = new CacheService({ adapter: b.adapter, correctnessCritical, telemetry: { onError } })
    const resolver = vi.fn(async () => "12345")
    const read = (maxEntryBytes: number) => cache.getOrSet("k", resolver, tags, undefined, { maxEntryBytes })
    await expect(Promise.all([read(6), read(6)])).resolves.toEqual(["12345", "12345"])
    expect(resolver).toHaveBeenCalledTimes(1)
    expect(b.writes).toEqual({ set: [], listed: 0 })
    expect(onError).not.toHaveBeenCalled()
    await read(7)
    await read(7)
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(b.values.size).toBe(tags.length > 0 ? 2 : 1)
  })

  it("measures nothing without a limit", async () => {
    const toJSON = vi.fn(() => "x")
    const b = backend()
    await new CacheService({ adapter: b.adapter }).getOrSet("k", async () => ({ toJSON }), ["rows"])
    expect(toJSON).not.toHaveBeenCalled()
    expect(b.values.size).toBe(2)
  })

  it.each([0, -1, 1.5, Number.NaN])("refuses maxEntryBytes %s before it touches the backend", async (maxEntryBytes) => {
    const b = backend()
    const get = vi.spyOn(b.adapter, "get")
    await expect(new CacheService({ adapter: b.adapter }).getOrSet("k", async () => 1, [], undefined, { maxEntryBytes })).rejects.toThrow("Cache maxEntryBytes must be a positive safe integer")
    expect(get).not.toHaveBeenCalled()
  })

  it("reports every failure of the call to its own telemetry instead of the service's", async () => {
    const b = backend()
    const [service, call] = [vi.fn(), vi.fn()]
    const cache = new CacheService({ adapter: b.adapter, telemetry: { onError: service } })
    const operations = () => call.mock.calls.map(([event]) => (event as { operation: string }).operation)
    const options = { telemetry: { onError: call } }
    b.state.unreadable = isPayload
    await cache.getOrSet("untagged", async () => 1, [], undefined, options)
    b.state.unreadable = isNonce
    await cache.getOrSet("nonce", async () => 1, ["rows"], undefined, options)
    b.state.unreadable = never
    await cache.getOrSet("late nonce", async () => { b.state.unreadable = isNonce; return 1 }, ["rows"], undefined, options)
    b.state.unreadable = never
    await cache.getOrSet("value", async () => 1, ["rows"], undefined, options)
    b.state.unreadable = isPayload
    b.adapter.set = async (key) => { await cache.delete(key); throw new Error("cannot write") }
    await cache.getOrSet("value", async () => 1, ["rows"], undefined, options)
    b.state.unreadable = never
    await cache.getOrSet("refused nonce", async () => 1, ["rows"], undefined, options)
    expect(operations()).toEqual(["get", "get", "get", "get", "set", "set"])
    b.adapter.set = async () => { await cache.delete("overtaken"); b.adapter.delete = async () => { throw new Error("cannot delete") } }
    await cache.getOrSet("overtaken", async () => 1, [], undefined, options)
    expect(operations().at(-1)).toBe("delete")
    expect(service).not.toHaveBeenCalled()
  })
})
