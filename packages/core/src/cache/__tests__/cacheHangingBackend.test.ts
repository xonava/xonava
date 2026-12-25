import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BEST_EFFORT_WAIT_MS } from "../../resilience"
import { CacheService, type CacheAdapter } from "../cache"

type Call = "get" | "set" | "getTagGeneration"

/** A backend whose `hangs` calls do not settle until `release`, and then take effect. */
function backend(hangs: (call: Call, key: string) => boolean) {
  const values = new Map<string, unknown>()
  const waiting: (() => void)[] = []
  const pass = (call: Call, key: string) => hangs(call, key) ? new Promise<void>((resolve) => { waiting.push(resolve) }) : Promise.resolve()
  const adapter: CacheAdapter = {
    capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" },
    get: async <T>(key: string) => { await pass("get", key); return values.get(key) as T | undefined },
    set: async (key, data) => { await pass("set", key); values.set(key, data) },
    delete: async (key) => values.delete(key),
    has: async (key) => values.has(key),
    clear: async () => values.clear(),
    addToTag: async () => undefined,
    getTagKeys: async () => [],
    deleteTag: async () => undefined,
    getTagGeneration: async (tag) => { await pass("getTagGeneration", tag); return "1" },
    advanceTagGeneration: async () => "2",
  }
  return { adapter, values, release: () => { for (const resolve of waiting.splice(0)) resolve() } }
}
const settle = () => vi.advanceTimersByTimeAsync(BEST_EFFORT_WAIT_MS * 3)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe.each([{ correctnessCritical: true }, { correctnessCritical: false }])("a cache backend that does not answer (critical: $correctnessCritical)", ({ correctnessCritical }) => {
  it.each([
    { call: "get" as const, tags: ["rows"] },
    { call: "get" as const, tags: [] as string[] },
    { call: "set" as const, tags: ["rows"] },
    { call: "set" as const, tags: [] as string[] },
  ])("does not hold back the answer or later reads of the key when $call hangs (tags: $tags)", async ({ call, tags }) => {
    const onError = vi.fn()
    let hanging = true
    const cache = new CacheService({ adapter: backend((made) => hanging && made === call).adapter, correctnessCritical, telemetry: { onError } })
    const first = cache.getOrSet("k", async () => "first", tags)
    await settle()
    await expect(first).resolves.toBe("first")
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ operation: call }))
    hanging = false
    await expect(cache.getOrSet("k", async () => "second", tags)).resolves.toMatch(/first|second/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("waits no longer than the limit for a write", async () => {
    const { adapter } = backend((made) => made === "set")
    const read = new CacheService({ adapter, correctnessCritical }).getOrSet("k", async () => "value")
    const done = vi.fn()
    void read.then(done)
    await vi.advanceTimersByTimeAsync(BEST_EFFORT_WAIT_MS - 1)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledWith("value")
  })

  it("removes a write that lands after it was given up, so a delete in between is not undone", async () => {
    let hanging = true
    const { adapter, values, release } = backend((made) => hanging && made === "set")
    const cache = new CacheService({ adapter, correctnessCritical })
    const read = cache.getOrSet("k", async () => "old")
    await settle()
    await expect(read).resolves.toBe("old")
    hanging = false
    await cache.delete("k")
    release()
    await settle()
    expect(values.size).toBe(0)
    await expect(cache.getOrSet("k", async () => "new")).resolves.toBe("new")
  })
})

describe("a tag generation that does not come", () => {
  it("fails a correctness-critical read after the limit, before the resolver runs", async () => {
    const resolver = vi.fn(async () => "value")
    const read = new CacheService({ adapter: backend((made) => made === "getTagGeneration").adapter, correctnessCritical: true }).getOrSet("k", resolver, ["rows"])
    const refused = expect(read).rejects.toThrow("did not finish in time")
    await settle()
    await refused
    expect(resolver).not.toHaveBeenCalled()
  })

  it("is replaced by the local one in a best-effort cache", async () => {
    const read = new CacheService({ adapter: backend((made) => made === "getTagGeneration").adapter }).getOrSet("k", async () => "value", ["rows"])
    await settle()
    await expect(read).resolves.toBe("value")
  })
})

it("still reports a failure to clean up while the caller waits", async () => {
  const { adapter } = backend(() => false)
  const cache = new CacheService({ adapter, correctnessCritical: true })
  const set = adapter.set.bind(adapter)
  adapter.set = async (key, data) => { await cache.delete("k"); return set(key, data) }
  let deletes = 0
  adapter.delete = async () => { deletes += 1; if (deletes > 2) throw new Error("cannot delete"); return true }
  await expect(cache.getOrSet("k", async () => "old")).rejects.toThrow("cannot delete")
})
