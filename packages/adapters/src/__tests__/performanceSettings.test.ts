import { describe, expect, it, vi } from "vitest"
import { pgTable, text as pgText, timestamp } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { resolveNumberSetting } from "@xonava/core/domain"
import { DrizzleMySqlJobStore } from "../drizzle-mysql/drizzleJobStore"
import { createDrizzlePgOutboxTableRetention } from "../drizzle-pg/drizzleOutboxSink"
import { D1AtomicRecordBackend } from "../drizzle-d1/d1AtomicRecordBackend"
import { InMemoryCacheAdapter } from "../cache/inMemoryCacheAdapter"
import { InMemoryRateLimitStore } from "../cache/inMemoryRateLimitStore"
import { KvCacheAdapter } from "../cache/kvCacheAdapter"
import { createPgFullTextSearchPort } from "../drizzle-pg/fullTextSearch"
import { validateNodeOptions } from "../http/nodeAdapter"
import { createScriptedDb } from "./support/scriptedDb"
import { createScriptedMySqlPool } from "./support/scriptedPool"

const setting = (value: number | undefined) => resolveNumberSetting("someSetting", { default: 10, min: 2, max: 20 }, value)

describe("resolveNumberSetting", () => {
  it("uses the default when absent and accepts the bounds", () => {
    expect(setting(undefined)).toBe(10)
    expect(setting(2)).toBe(2)
    expect(setting(20)).toBe(20)
  })
  it("refuses anything else at startup, naming the setting, the range and the fix", () => {
    for (const bad of [1, 21, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => setting(bad)).toThrow(ConfigurationError)
      expect(() => setting(bad)).toThrow(/someSetting must be a whole number from 2 to 20 \(default 10\).*Fix: set someSetting inside that range/)
    }
  })
})

describe("MySQL job store deadLetterSweepLimit", () => {
  it("is validated when the store is built", () => {
    const pool = createScriptedMySqlPool(() => [])
    for (const bad of [0, 1001, 0.5]) expect(() => new DrizzleMySqlJobStore(pool.pool as never, { deadLetterSweepLimit: bad })).toThrow(/deadLetterSweepLimit must be a whole number from 1 to 1000.*Fix:/)
    expect(() => new DrizzleMySqlJobStore(pool.pool as never, { deadLetterSweepLimit: 1000 })).not.toThrow()
  })
  it("limits the sweep to the configured size, 100 by default", async () => {
    const limits: unknown[] = []
    for (const options of [{}, { deadLetterSweepLimit: 7 }]) {
      const scripted = createScriptedMySqlPool((call) => (call.sql.startsWith("SELECT id,attempt") ? [] : { affectedRows: 0 }))
      await new DrizzleMySqlJobStore(scripted.pool as never, options).claimDue({ workerId: "w", leaseDurationMs: 1_000, limit: 1, requester: { scope: "system" } as never, now: new Date(0) }).catch(() => undefined)
      limits.push(scripted.calls.find((call) => call.sql.startsWith("SELECT id,attempt"))?.params.at(-1))
    }
    expect(limits).toEqual([100, 7])
  })
})

describe("outbox retention deliveryCheckConcurrency", () => {
  const table = pgTable("outbox", { id: pgText("id"), idempotencyScope: pgText("idempotency_scope"), createdAt: timestamp("created_at") })
  const rows = Array.from({ length: 10 }, (_, index) => ({ id: `m${index}`, idempotencyScope: "s", createdAt: new Date(0) }))
  const build = (deliveryCheckConcurrency?: number) => {
    let running = 0
    let peak = 0
    const delivery = {
      get: vi.fn(async (_key: OutboxDeliveryKey) => {
        running++
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 1))
        running--
        return { state: "pending" } as OutboxDeliveryRecord
      }),
    }
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? rows : { rowCount: 0 }))
    const retention = createDrizzlePgOutboxTableRetention(scripted.db as never, table, { delivery, ...(deliveryCheckConcurrency === undefined ? {} : { deliveryCheckConcurrency }) })
    return { retention, peak: () => peak }
  }
  it("checks 16 at a time by default and the configured number when set", async () => {
    const byDefault = build()
    await byDefault.retention.prune({ olderThanMs: 1 })
    expect(byDefault.peak()).toBe(10)
    const three = build(3)
    await three.retention.prune({ olderThanMs: 1 })
    expect(three.peak()).toBe(3)
    const one = build(1)
    await one.retention.prune({ olderThanMs: 1 })
    expect(one.peak()).toBe(1)
  })
  it("is validated when the retention is built", () => {
    for (const bad of [0, 257, 1.5]) expect(() => build(bad)).toThrow(/deliveryCheckConcurrency must be a whole number from 1 to 256 \(default 16\).*Fix:/)
  })
})

describe("cache adapter settings", () => {
  it("sweepBatch is validated on the in-memory cache and rate limit store", () => {
    for (const bad of [0, 10_001, 1.5]) {
      expect(() => new InMemoryCacheAdapter({ sweepBatch: bad })).toThrow(/sweepBatch must be a whole number from 1 to 10000.*Fix:/)
      expect(() => new InMemoryRateLimitStore(Date.now, { sweepBatch: bad })).toThrow(/sweepBatch must be a whole number from 1 to 10000.*Fix:/)
    }
  })
  it("sweepBatch bounds how many expired buckets one call removes", async () => {
    const left: number[] = []
    for (const sweepBatch of [undefined, 2]) {
      let now = 0
      const store = new InMemoryRateLimitStore(() => now, sweepBatch === undefined ? {} : { sweepBatch })
      for (let i = 0; i < 100; i++) await store.increment(`k${i}`, 10)
      now = 100
      await store.increment("fresh", 10)
      left.push((store as unknown as { buckets: Map<string, unknown> }).buckets.size)
    }
    expect(left[0]).toBe(70)
    expect(left[1]).toBe(99)
  })
  it("maxTagMembers is validated and bounds a KV tag list", async () => {
    const kv = { get: vi.fn(), put: vi.fn(), delete: vi.fn() }
    for (const bad of [0, 100_001, 2.5]) expect(() => new KvCacheAdapter(kv as never, { maxTagMembers: bad })).toThrow(/maxTagMembers must be a whole number from 1 to 100000.*Fix:/)
    expect(() => new KvCacheAdapter(kv as never, {})).not.toThrow()
  })
})

describe("settings that were not checked before", () => {
  const notes = pgTable("notes", { id: pgText("id").primaryKey(), title: pgText("title") })
  const note = { definition: { name: "note" }, table: notes, columnMap: { id: notes.id, title: notes.title } } as never
  it.each<[string, readonly [number, number], (value: number) => unknown]>([
    ["D1AtomicRecordBackend maxRetries", [1, 1_000], (maxRetries) => new D1AtomicRecordBackend({ database: {} as never, table: "records", encodeKey: String, maxRetries })],
    ["Full-text search maxResults", [1, 10_000], (maxResults) => createPgFullTextSearchPort({} as never, note, { portKey: "p", fields: ["title"], maxResults })],
    ["Full-text search maxQueryBytes", [1, 65_536], (maxQueryBytes) => createPgFullTextSearchPort({} as never, note, { portKey: "p", fields: ["title"], maxQueryBytes })],
    ["maxBodyBytes", [0, 2 ** 30], (maxBodyBytes) => validateNodeOptions({ origin: "http://localhost", maxBodyBytes })],
  ])("%s", (name, [min, max], make) => {
    for (const value of [min, max]) expect(() => make(value)).not.toThrow()
    for (const value of [min - 1, max + 1, min + 0.5, Number.NaN]) expect(() => make(value)).toThrow(new RegExp(`${name} must be a whole number from ${min} to ${max}.*Fix:`))
  })
})
