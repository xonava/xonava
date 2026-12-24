/**
 * One test per write that 0.12 removed: what that write was, or could have been, protecting. The KV fake models Cloudflare's
 * eventual visibility (`delayed`), and two `CacheService` instances stand for two processes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CacheAdapterError, CacheService } from "@xonava/core/cache"
import { KvCacheAdapter } from "../kvCacheAdapter"
import { InMemoryCacheAdapter } from "../inMemoryCacheAdapter"
import { SharedGenerationCacheAdapter } from "../sharedGenerationCacheAdapter"
import type { TagGenerationStore } from "../dbTagGenerationStore"
import { KvCacheAdapter011 } from "./fixtures/kvCacheAdapter011"
import { FakeKv } from "./fixtures/fakeKv"

const TTL = 120_000

function database() {
  const generations = new Map<string, number>()
  const down = { read: false, advance: false }
  const store: TagGenerationStore = {
    getTagGeneration: async (tag) => { if (down.read) throw new Error("down"); return String(generations.get(tag) ?? 0) },
    advanceTagGeneration: async (tag) => { if (down.advance) throw new Error("down"); generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  return { store, down }
}

/** Two processes over one KV namespace and one generation table. */
function fleet(critical: boolean) {
  const kv = new FakeKv()
  const dbs = [database(), database()]
  const generations = database()
  const process = (index: number) => {
    const store: TagGenerationStore = {
      getTagGeneration: async (tag) => { if (dbs[index]!.down.read) throw new Error("down"); return generations.store.getTagGeneration(tag) },
      advanceTagGeneration: async (tag) => { if (dbs[index]!.down.advance) throw new Error("down"); return generations.store.advanceTagGeneration(tag) },
    }
    const adapter = new SharedGenerationCacheAdapter({ payload: new KvCacheAdapter(kv as never), generations: store })
    return new CacheService({ adapter, correctnessCritical: critical, defaultTtlMs: TTL })
  }
  return { kv, a: process(0), b: process(1), downA: dbs[0]!.down, downB: dbs[1]!.down }
}

/** A resolver that waits until released, so an invalidation can land while it runs. */
function gate(value: string) {
  let release!: () => void
  let entered!: () => void
  const running = new Promise<void>((resolve) => { entered = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  return { running, release, resolver: async () => { entered(); await released; return value } }
}

const next = (value: string) => async () => value

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers() })

describe.each([["critical", true], ["best-effort", false]])("no membership list, %s", (_mode, critical) => {
  it("writes none, and a reader between the fill and the invalidation does not keep the value", async () => {
    const { kv, a, b } = fleet(critical)
    await a.getOrSet("k", next("old"), ["t"], TTL)
    expect(kv.keys().filter((key) => key.includes("__tag__"))).toEqual([])
    expect(await b.getOrSet("k", next("unused"), ["t"], TTL)).toBe("old")
    await b.invalidateTag("t")
    expect(await a.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
    expect(await b.getOrSet("k", next("unused"), ["t"], TTL)).toBe("new")
  })

  it("a writer that finishes after the invalidation is never read", async () => {
    const { a, b } = fleet(critical)
    const slow = gate("old")
    const filling = a.getOrSet("k", slow.resolver, ["t"], TTL)
    await slow.running
    await b.invalidateTag("t")
    slow.release()
    expect(await filling).toBe("old")
    expect(await b.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
    expect(await a.getOrSet("k", next("unused"), ["t"], TTL)).toBe("new")
  })

  it("stays fenced while KV still shows the old values", async () => {
    const { kv, a, b } = fleet(critical)
    kv.delayed = true
    await a.getOrSet("k", next("old"), ["t"], TTL)
    kv.propagate()
    await b.invalidateTag("t")
    expect(await a.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
  })
})

describe("best-effort with a failing generation store", () => {
  it("reports an invalidation it could not apply instead of relying on a list that is no longer written", async () => {
    const { a, b, downB } = fleet(false)
    await a.getOrSet("k", next("old"), ["t"], TTL)
    downB.advance = true
    await expect(b.invalidateTag("t")).rejects.toBeInstanceOf(CacheAdapterError)
    await expect(b.invalidateTags(["t", "u"])).rejects.toBeInstanceOf(CacheAdapterError)
    // The instance that was told to invalidate stops serving the value all the same.
    expect(await b.getOrSet("k", next("mine"), ["t"], TTL)).toBe("mine")
  })

  it("still lists an entry stored without a backend generation, so another process can invalidate it", async () => {
    const { kv, a, b, downA } = fleet(false)
    downA.read = true
    await a.getOrSet("k", next("old"), ["t"], TTL)
    expect(kv.keys()).toContain("__cache__:__tag__:t")
    await b.invalidateTag("t")
    expect(await a.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
  })

  it("keeps lists, and swallows a refused advance, on an adapter that does not declare its generations decide", async () => {
    const kv = new FakeKv()
    const adapter = new KvCacheAdapter(kv as never)
    const a = new CacheService({ adapter })
    const b = new CacheService({ adapter })
    await a.getOrSet("k", next("old"), ["t"], TTL)
    vi.spyOn(adapter, "advanceTagGeneration").mockRejectedValue(new Error("429"))
    await expect(b.invalidateTag("t")).resolves.toBeUndefined()
    expect(await a.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
  })
})

describe("a key nonce that outlives the value", () => {
  it.each([["critical", true], ["best-effort", false]])("is still retired by delete, also against a refill in flight (%s)", async (_mode, critical) => {
    const { kv, a, b } = fleet(critical)
    await a.getOrSet("k", next("v1"), ["t"], TTL)
    vi.advanceTimersByTime(TTL + 1_000)
    const puts = kv.counts.put
    const slow = gate("old")
    const filling = a.getOrSet("k", slow.resolver, ["t"], TTL)
    await slow.running
    // In 0.11 the nonce had expired with the value, so this delete left nothing for the refill to notice.
    await b.delete("k")
    slow.release()
    expect(await filling).toBe("old")
    expect(kv.counts.put).toBe(puts)
    expect(await b.getOrSet("k", next("new"), ["t"], TTL)).toBe("new")
    expect(await a.getOrSet("k", next("unused"), ["t"], TTL)).toBe("new")
  })

  it("a refill writes the value only, and a delete then hides it once KV shows the delete", async () => {
    const { kv, a, b } = fleet(true)
    await a.getOrSet("k", next("v1"), ["t"], TTL)
    vi.advanceTimersByTime(TTL + 1_000)
    const puts = kv.counts.put
    await a.getOrSet("k", next("v2"), ["t"], TTL)
    expect(kv.counts.put).toBe(puts + 1)
    kv.delayed = true
    await b.delete("k")
    kv.propagate()
    expect(await a.getOrSet("k", next("v3"), ["t"], TTL)).toBe("v3")
  })

  it("lives ten value lifetimes, after which the next fill writes a new one", async () => {
    const { kv, a } = fleet(true)
    await a.getOrSet("k", next("v1"), ["t"], TTL)
    const nonce = () => kv.keys().find((key) => key.includes('"nonce"'))!
    const first = kv.raw(nonce()) as { v: string }
    vi.advanceTimersByTime(10 * TTL)
    expect(nonce()).toBeUndefined()
    await a.getOrSet("k", next("v2"), ["t"], TTL)
    expect((kv.raw(nonce()) as { v: string }).v).not.toBe(first.v)
  })
})

describe("one write for concurrent misses", () => {
  it.each([[0], [1]])("twenty callers with %i tags store the value once", async (count) => {
    const { kv, a } = fleet(true)
    const resolver = vi.fn(async () => "v")
    await Promise.all(Array.from({ length: 20 }, () => a.getOrSet("k", resolver, ["t"].slice(0, count), TTL)))
    expect(resolver).toHaveBeenCalledTimes(1)
    expect(kv.counts.put).toBe(1 + count)
  })

  it("in process memory too", async () => {
    const adapter = new InMemoryCacheAdapter()
    const set = vi.spyOn(adapter, "set")
    const cache = new CacheService({ adapter })
    await Promise.all(Array.from({ length: 20 }, () => cache.getOrSet("k", next("v"))))
    expect(set).toHaveBeenCalledTimes(1)
  })
})

describe("KV writes that were removed or kept", () => {
  it("reading an expired copy does not delete the newer value behind it", async () => {
    const kv = new FakeKv()
    const cache = new KvCacheAdapter(kv as never)
    await cache.set("k", "old", 1_000)
    vi.advanceTimersByTime(2_000)
    kv.delayed = true
    await cache.set("k", "new", TTL)
    expect(await cache.get("k")).toBeUndefined()
    expect(await cache.has("k")).toBe(false)
    kv.propagate()
    expect(await cache.get("k")).toBe("new")
  })

  it("delete still deletes when the read before it saw nothing", async () => {
    const kv = new FakeKv()
    const cache = new KvCacheAdapter(kv as never)
    kv.delayed = true
    await cache.set("k", "v", TTL)
    expect(await cache.delete("k")).toBe(false)
    kv.propagate()
    expect(await cache.get("k")).toBeUndefined()
  })

  // Why "the list holds the key" is not enough to skip its write: that copy may predate a deleteTag.
  it("a list read from before a deleteTag does not leave a new value out", async () => {
    const kv = new FakeKv()
    const cache = new KvCacheAdapter(kv as never)
    await cache.set("k", "v1", TTL)
    await cache.addToTag("t", "k")
    kv.delayed = true
    await cache.deleteTag("t")
    await cache.set("k", "v2", TTL)
    kv.propagate("__cache__:k")
    await cache.addToTag("t", "k")
    kv.propagate()
    await cache.deleteTag("t")
    kv.propagate()
    expect(await cache.get("k")).toBeUndefined()
  })

  // The window that remains, unchanged from 0.11: the list and the value are both read from before the deleteTag.
  it.each([["0.11", KvCacheAdapter011], ["0.12", KvCacheAdapter]])("%s misses a retag when both reads are stale", async (_version, Adapter) => {
    const kv = new FakeKv()
    const cache = new Adapter(kv as never)
    await cache.set("k", "v1", TTL)
    await cache.addToTag("t", "k")
    kv.delayed = true
    await cache.deleteTag("t")
    await cache.set("k", "v2", TTL)
    await cache.addToTag("t", "k")
    kv.propagate()
    expect(kv.keys()).not.toContain("__cache__:__tag__:t")
  })
})
