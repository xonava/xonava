import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CacheService, type CacheAdapter } from "@xonava/core/cache"
import { InMemoryCacheAdapter } from "../inMemoryCacheAdapter"
import { KvCacheAdapter } from "../kvCacheAdapter"
import { SharedGenerationCacheAdapter } from "../sharedGenerationCacheAdapter"
import type { TagGenerationStore } from "../dbTagGenerationStore"
import { FakeKv } from "./fixtures/fakeKv"

/**
 * What an application chooses to cache is decided in the core service, so one scenario must read the same over every
 * shipped adapter: the values served, how often the resolver ran and which calls the adapter got.
 */
function sharedOver(payload: CacheAdapter): CacheAdapter {
  const generations = new Map<string, number>()
  const store: TagGenerationStore = {
    getTagGeneration: async (tag) => String(generations.get(tag) ?? 0),
    getTagGenerations: async (tags) => tags.map((tag) => String(generations.get(tag) ?? 0)),
    advanceTagGeneration: async (tag) => { generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  return new SharedGenerationCacheAdapter({ payload, generations: store })
}
const kv = () => new KvCacheAdapter(new FakeKv() as never)
const setups: [string, () => CacheAdapter, boolean][] = [
  ["InMemory, best-effort", () => new InMemoryCacheAdapter(), false],
  ["KV, best-effort", kv, false],
  ["Shared(InMemory), best-effort", () => sharedOver(new InMemoryCacheAdapter()), false],
  ["Shared(InMemory), critical", () => sharedOver(new InMemoryCacheAdapter()), true],
  ["Shared(KV), best-effort", () => sharedOver(kv()), false],
  ["Shared(KV), critical", () => sharedOver(kv()), true],
]

async function scenario(adapter: CacheAdapter, correctnessCritical: boolean) {
  const log: unknown[] = []
  let unreadable: "nonce" | "value" | undefined
  let sets = 0
  const [get, set] = [adapter.get.bind(adapter), adapter.set.bind(adapter)]
  adapter.get = async (key: string) => {
    if (unreadable !== undefined && (unreadable === "nonce") === key.startsWith("__generation__:\"nonce\":")) throw new Error("cannot read")
    return get(key) as never
  }
  adapter.set = async (...args) => { sets++; return set(...args) }
  const failures: string[] = []
  const cache = new CacheService({ adapter, correctnessCritical, telemetry: { onError: ({ operation }) => failures.push(operation) } })
  let version = 0
  const page = { rows: [{ id: "a", at: new Date(0), amount: 10n ** 20n }], page: 1 }
  const read = async (step: string, ttlMs?: number, maxEntryBytes?: number) => {
    const before = sets
    const value = await cache.getOrSet("k", async () => ({ ...page, version: ++version }), ["rows"], ttlMs, maxEntryBytes === undefined ? {} : { maxEntryBytes })
    log.push([step, value.version, value.rows[0], sets - before, failures.splice(0)])
  }
  await read("over the limit", undefined, 50)
  await read("over the limit again", undefined, 50)
  await read("within the limit", 1_000, 200)
  await read("a hit, whatever the limit", undefined, 1)
  vi.advanceTimersByTime(1_001)
  await read("expired after its own ttl", 5_000)
  vi.advanceTimersByTime(4_000)
  await read("still there")
  unreadable = "nonce"
  await read("nonce cannot be read")
  unreadable = undefined
  await read("the old value is still valid")
  unreadable = "value"
  await read("value cannot be read")
  unreadable = undefined
  await read("the replacement is served")
  await cache.invalidateTag("rows")
  await read("after a write")
  await cache.delete("k")
  await read("after a delete")
  return log
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers() })

it("choosing what is cached works the same over every adapter", async () => {
  const at = { id: "a", at: new Date(0), amount: 10n ** 20n }
  const expected = [
    ["over the limit", 1, at, 0, []],
    ["over the limit again", 2, at, 0, []],
    ["within the limit", 3, at, 2, []],
    ["a hit, whatever the limit", 3, at, 0, []],
    ["expired after its own ttl", 4, at, 1, []],
    ["still there", 4, at, 0, []],
    ["nonce cannot be read", 5, at, 0, ["get"]],
    ["the old value is still valid", 4, at, 0, []],
    ["value cannot be read", 6, at, 1, ["get"]],
    ["the replacement is served", 6, at, 0, []],
    ["after a write", 7, at, 1, []],
    ["after a delete", 8, at, 2, []],
  ]
  for (const [name, adapter, critical] of setups) expect(await scenario(adapter(), critical), name).toEqual(expected)
})
