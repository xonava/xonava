import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CacheService, type CacheAdapter } from "@xonava/core/cache"
import { InMemoryCacheAdapter } from "../inMemoryCacheAdapter"
import { KvCacheAdapter } from "../kvCacheAdapter"
import { SharedGenerationCacheAdapter } from "../sharedGenerationCacheAdapter"
import type { TagGenerationStore } from "../dbTagGenerationStore"
import { FakeKv } from "./fixtures/fakeKv"

/** Counts every backend operation of each shipped adapter combination. The table in docs/spec/cache.md is this output. */
const TTL_MS = 120_000

function setup(payload: "memory" | "kv", shared: boolean, critical: boolean) {
  const kv = new FakeKv()
  const memory = { reads: 0, writes: 0 }
  const sql = { statements: 0 }
  let base: CacheAdapter
  if (payload === "kv") base = new KvCacheAdapter(kv as never)
  else {
    const inner = new InMemoryCacheAdapter()
    for (const name of ["get", "has", "getTagKeys", "getTagGeneration"] as const) {
      const method = inner[name].bind(inner) as (...args: unknown[]) => unknown
      Object.assign(inner, { [name]: (...args: unknown[]) => { if (name !== "getTagGeneration" || !shared) memory.reads++; return method(...args) } })
    }
    for (const name of ["set", "delete", "addToTag", "deleteTag", "advanceTagGeneration"] as const) {
      const method = inner[name].bind(inner) as (...args: unknown[]) => unknown
      Object.assign(inner, { [name]: (...args: unknown[]) => { memory.writes++; return method(...args) } })
    }
    base = inner
  }
  const generations = new Map<string, number>()
  const store: TagGenerationStore = {
    getTagGeneration: async (tag) => { sql.statements++; return String(generations.get(tag) ?? 0) },
    getTagGenerations: async (tags) => { sql.statements++; return tags.map((tag) => String(generations.get(tag) ?? 0)) },
    advanceTagGeneration: async (tag) => { sql.statements++; generations.set(tag, (generations.get(tag) ?? 0) + 1); return String(generations.get(tag)) },
  }
  const adapter = shared ? new SharedGenerationCacheAdapter({ payload: base, generations: store }) : base
  const service = new CacheService({ adapter, correctnessCritical: critical, defaultTtlMs: TTL_MS })
  const snapshot = () => ({ ...kv.counts, sql: sql.statements, reads: memory.reads, writes: memory.writes })
  const measure = async (work: () => Promise<unknown>): Promise<string> => {
    const before = snapshot()
    await work()
    const after = snapshot()
    const d = (key: keyof typeof before) => after[key] - before[key]
    const parts = payload === "kv" ? [`KV ${d("get")}/${d("put")}/${d("delete")}`] : [`mem ${d("reads")}/${d("writes")}`]
    if (shared) parts.push(`SQL ${d("sql")}`)
    return parts.join(", ")
  }
  return { service, measure }
}

const combos = [
  ["InMemory, best-effort", "memory", false, false],
  ["KV, best-effort", "kv", false, false],
  ["Shared(InMemory), best-effort", "memory", true, false],
  ["Shared(InMemory), critical", "memory", true, true],
  ["Shared(KV), best-effort", "kv", true, false],
  ["Shared(KV), critical", "kv", true, true],
] as const

async function measureAll(): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {}
  for (const [name, payload, shared, critical] of combos) {
    const row: Record<string, string> = {}
    for (const count of [0, 1, 3]) {
      const tags = ["a", "b", "c"].slice(0, count)
      const { service, measure } = setup(payload, shared, critical)
      const read = () => service.getOrSet("k", async () => "value", tags, TTL_MS)
      row[`first read, ${count} tags`] = await measure(read)
      row[`hit, ${count} tags`] = await measure(read)
      vi.advanceTimersByTime(TTL_MS + 1_000)
      row[`refresh, ${count} tags`] = await measure(read)
    }
    const invalidated = setup(payload, shared, critical)
    await invalidated.service.getOrSet("k", async () => "value", ["a"], TTL_MS)
    row["invalidate 1 tag"] = await invalidated.measure(() => invalidated.service.invalidateTag("a"))
    const deleted = setup(payload, shared, critical)
    await deleted.service.getOrSet("k", async () => "value", ["a"], TTL_MS)
    row["delete key"] = await deleted.measure(() => deleted.service.delete("k"))
    out[name] = row
  }
  return out
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers() })

describe("backend operations per cache operation", () => {
  it("matches the table in docs/spec/cache.md", async () => {
    const spec = readFileSync(new URL("../../../../../docs/spec/cache.md", import.meta.url), "utf8")
    const measured = await measureAll()
    const columns = Object.values(measured)
    for (const operation of Object.keys(columns[0]!)) {
      const row = `| ${[operation, ...columns.map((column) => column[operation])].join(" | ")} |`
      expect(spec.split("\n").map((line) => line.replace(/ \(0\.11: [^)]*\)/g, ""))).toContain(row)
    }
  })
})
