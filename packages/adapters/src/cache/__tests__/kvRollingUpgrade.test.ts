/** 0.11 and 0.12 processes on one KV namespace: the other's entries are read correctly or not at all. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CacheService, type CacheAdapter } from "@xonava/core/cache"
import { KvCacheAdapter } from "../kvCacheAdapter"
import { KvCacheAdapter011 } from "./fixtures/kvCacheAdapter011"
import { FakeKv } from "./fixtures/fakeKv"

const TTL = 120_000
const value = { at: new Date(0), n: 12n, tags: new Set(["a"]) }

type Version = "0.11" | "0.12"
const DIRECTIONS: [Version, Version][] = [["0.11", "0.12"], ["0.12", "0.11"]]

function namespace() {
  const kv = new FakeKv()
  const adapters: Record<Version, CacheAdapter> = { "0.11": new KvCacheAdapter011(kv as never), "0.12": new KvCacheAdapter(kv as never) }
  return { kv, adapters }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers() })

describe.each(DIRECTIONS)("written by %s, used by %s", (writer, other) => {
  it("reads the same value, until it expires", async () => {
    const { adapters } = namespace()
    await adapters[writer].set("k", value, TTL)
    expect(await adapters[other].get("k")).toEqual(value)
    expect(await adapters[other].has("k")).toBe(true)
    vi.advanceTimersByTime(TTL)
    expect(await adapters[other].get("k")).toBeUndefined()
  })

  it("is overwritten by the other", async () => {
    const { adapters } = namespace()
    await adapters[writer].set("k", "first", TTL)
    await adapters[other].set("k", "second", TTL)
    expect(await adapters[writer].get("k")).toBe("second")
  })

  it.each([[TTL], [undefined]])("is deleted by the other, leaving no key without an expiry (ttl %s)", async (ttl) => {
    const { kv, adapters } = namespace()
    await adapters[writer].set("k", 1, ttl)
    expect(await adapters[other].delete("k")).toBe(true)
    expect(await adapters[writer].get("k")).toBeUndefined()
    expect(kv.keys().filter((key) => !kv.hasExpiry(key))).toEqual([])
  })

  it("is removed by the other's deleteTag", async () => {
    const { kv, adapters } = namespace()
    await adapters[writer].set("k", 1)
    await adapters[writer].addToTag("t", "k")
    await adapters[other].deleteTag("t")
    expect(await adapters[writer].get("k")).toBeUndefined()
    expect(await adapters[other].get("k")).toBeUndefined()
    expect(kv.keys()).toEqual([])
  })

  it("is removed by either side's deleteTag after the other tagged the same list", async () => {
    for (const deleter of [writer, other]) {
      const { adapters } = namespace()
      await adapters[writer].set("k", 1, TTL)
      await adapters[writer].addToTag("t", "k")
      await adapters[other].set("j", 2, TTL)
      await adapters[other].addToTag("t", "j")
      await adapters[deleter].deleteTag("t")
      expect(await adapters["0.12"].get("k")).toBeUndefined()
      expect(await adapters["0.12"].get("j")).toBeUndefined()
    }
  })

  // The key is already listed by the first version, whose member names a revision key the second never writes.
  it("is removed after a rewrite and retag, also once the old revision key has expired", async () => {
    const { adapters } = namespace()
    await adapters[writer].set("k", "first", 60_000)
    await adapters[writer].addToTag("t", "k")
    await adapters[other].set("k", "second", 3_600_000)
    await adapters[other].addToTag("t", "k")
    vi.advanceTimersByTime(61_000)
    await adapters[writer].deleteTag("t")
    expect(await adapters[other].get("k")).toBeUndefined()
  })

  it("is invalidated through the other's cache service", async () => {
    const { adapters } = namespace()
    const services = { "0.11": new CacheService({ adapter: adapters["0.11"] }), "0.12": new CacheService({ adapter: adapters["0.12"] }) }
    for (const invalidate of [(s: CacheService) => s.invalidateTag("t"), (s: CacheService) => s.delete("k")]) {
      await services[writer].getOrSet("k", async () => "old", ["t"], TTL)
      expect(await services[other].getOrSet("k", async () => "unused", ["t"], TTL)).toBe("old")
      await invalidate(services[other])
      expect(await services[writer].getOrSet("k", async () => "new", ["t"], TTL)).toBe("new")
      await invalidate(services[writer])
      await invalidate(services[other])
    }
  })
})
