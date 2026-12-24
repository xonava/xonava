import { withoutHoldGuard } from "../../__tests__/support/holdGuard"
import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { MIN_INBOX_PROCESSED_TTL_MS } from "@xonava/core/events"
import { FencedInboxStore, FencedOutboxStore, assertDeliveryPruneSpec, deliveryPruneCutoff, type DeliveryPruneSpec } from "../fencedDeliveryStateMachine"
import { PgAtomicRecordBackend } from "../../drizzle-pg/pgAtomicRecordBackend"
import { MySqlAtomicRecordBackend } from "../../drizzle-mysql/mysqlAtomicBackends"
import { D1AtomicRecordBackend, type D1AtomicDatabase } from "../../drizzle-d1/d1AtomicRecordBackend"
import { createScriptedMySqlPool, createScriptedPgPool, type PoolCall } from "../../__tests__/support/scriptedPool"

const DAY = 86_400_000
const NOW = new Date("2026-01-10T00:00:00.000Z")
const backendWith = (prune?: (spec: DeliveryPruneSpec) => Promise<number>) => ({ transactional: true, transact: vi.fn(), read: vi.fn(), ...(prune ? { prune } : {}) })

describe("Fenced delivery store prune", () => {
  it("prunes published outbox records with the validated ttl and default limit", async () => {
    const prune = vi.fn(async () => 4)
    const store = new FencedOutboxStore(backendWith(prune) as never)
    expect(await store.prune({ publishedTtlMs: 5 })).toEqual({ deleted: 4 })
    expect(prune).toHaveBeenCalledWith({ state: "published", timeField: "publishedAt", ttlMs: 5, limit: 1000 })
    await store.prune({ publishedTtlMs: 1, limit: 3 })
    expect(prune).toHaveBeenLastCalledWith({ state: "published", timeField: "publishedAt", ttlMs: 1, limit: 3 })
  })

  it("prunes processed inbox records, never shorter than the longest retry delay", async () => {
    const prune = vi.fn(async () => 0)
    const store = new FencedInboxStore(backendWith(prune) as never)
    expect(await store.prune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS, limit: 10_000 })).toEqual({ deleted: 0 })
    expect(prune).toHaveBeenCalledWith({ state: "processed", timeField: "processedAt", ttlMs: MIN_INBOX_PROCESSED_TTL_MS, limit: 10_000 })
    expect(MIN_INBOX_PROCESSED_TTL_MS).toBe(7 * DAY)
  })

  it("validates before reaching the backend", async () => {
    const prune = vi.fn(async () => 1)
    const outbox = new FencedOutboxStore(backendWith(prune) as never)
    const inbox = new FencedInboxStore(backendWith(prune) as never)
    const refused: Array<[() => Promise<unknown>, string]> = [
      [() => outbox.prune({ publishedTtlMs: 0 }), "Outbox prune publishedTtlMs must be a positive safe integer"],
      [() => outbox.prune({ publishedTtlMs: 1.5 }), "Outbox prune publishedTtlMs must be a positive safe integer"],
      [() => outbox.prune({ publishedTtlMs: 1, limit: 0 }), "Delivery prune limit must be an integer from 1 to 10000"],
      [() => outbox.prune({ publishedTtlMs: 1, limit: 10_001 }), "Delivery prune limit must be an integer from 1 to 10000"],
      [() => inbox.prune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS - 1 }), `Inbox prune processedTtlMs must be a safe integer of at least ${MIN_INBOX_PROCESSED_TTL_MS} ms, the longest retry delay`],
      [() => inbox.prune({ processedTtlMs: Number.NaN }), `Inbox prune processedTtlMs must be a safe integer of at least ${MIN_INBOX_PROCESSED_TTL_MS} ms, the longest retry delay`],
      [() => inbox.prune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS, limit: 2.5 }), "Delivery prune limit must be an integer from 1 to 10000"],
    ]
    for (const [call, message] of refused) {
      const error = await call().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe(message)
    }
    expect(prune).not.toHaveBeenCalled()
  })

  it("refuses to prune through a backend that cannot", async () => {
    await expect(new FencedOutboxStore(backendWith() as never).prune({ publishedTtlMs: 1 })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("This delivery record backend cannot prune") }))
    await expect(new FencedInboxStore(backendWith() as never).prune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS })).rejects.toThrow("This delivery record backend cannot prune")
  })
})

describe("delivery prune spec and cutoff", () => {
  it("accepts only the two state and field pairs with positive integers", () => {
    expect(() => assertDeliveryPruneSpec({ state: "published", timeField: "publishedAt", ttlMs: 1, limit: 1 })).not.toThrow()
    expect(() => assertDeliveryPruneSpec({ state: "processed", timeField: "processedAt", ttlMs: 1, limit: 1 })).not.toThrow()
    for (const spec of [
      { state: "published", timeField: "processedAt", ttlMs: 1, limit: 1 },
      { state: "processed", timeField: "publishedAt", ttlMs: 1, limit: 1 },
      { state: "dead_lettered", timeField: "publishedAt", ttlMs: 1, limit: 1 },
      { state: "published", timeField: "publishedAt'; DROP TABLE x; --", ttlMs: 1, limit: 1 },
      { state: "published", timeField: "publishedAt", ttlMs: 0, limit: 1 },
      { state: "published", timeField: "publishedAt", ttlMs: 1.5, limit: 1 },
      { state: "published", timeField: "publishedAt", ttlMs: 1, limit: 0 },
      { state: "published", timeField: "publishedAt", ttlMs: 1, limit: 1.5 },
    ]) expect(() => assertDeliveryPruneSpec(spec as never), JSON.stringify(spec)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Invalid delivery prune spec") }))
  })

  it("computes the cutoff as an ISO instant ttl before the backend's now", () => {
    expect(deliveryPruneCutoff(NOW, DAY)).toBe("2026-01-09T00:00:00.000Z")
    expect(deliveryPruneCutoff(NOW, 1)).toBe("2026-01-09T23:59:59.999Z")
  })
})

const published: DeliveryPruneSpec = { state: "published", timeField: "publishedAt", ttlMs: DAY, limit: 25 }
const processed: DeliveryPruneSpec = { state: "processed", timeField: "processedAt", ttlMs: DAY, limit: 7 }

describe("PostgreSQL delivery record prune", () => {
  it("deletes a once-evaluated SKIP LOCKED batch judged by the database clock", async () => {
    const scripted = createScriptedPgPool((call: PoolCall) => (call.sql.startsWith("SELECT clock_timestamp()") ? [{ now: NOW }] : { rowCount: 3 }))
    const backend = new PgAtomicRecordBackend({ pool: scripted.pool, table: "app.records", encodeKey: () => "k" })
    expect(await backend.prune(published)).toBe(3)
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([
      ["SELECT clock_timestamp() AS now", []],
      ["DELETE FROM app.records WHERE record_key = ANY(ARRAY(SELECT record_key FROM app.records WHERE record->>'state' = $1::text AND record->>'publishedAt' < $2::text LIMIT $3 FOR UPDATE SKIP LOCKED)) AND record->>'state' = $1::text AND record->>'publishedAt' < $2::text", ["published", "2026-01-09T00:00:00.000Z", 25]],
    ])
    expect(scripted.events.at(-1)).toBe("release")
    const empty = createScriptedPgPool((call: PoolCall) => (call.sql.startsWith("SELECT clock_timestamp()") ? [{ now: NOW }] : { rows: [] }))
    expect(await new PgAtomicRecordBackend({ pool: empty.pool, table: "records", encodeKey: () => "k" }).prune(processed)).toBe(0)
    expect(empty.calls[1]!.params).toEqual(["processed", "2026-01-09T00:00:00.000Z", 7])
  })

  it("validates the spec first and releases the connection on failure", async () => {
    const untouched = createScriptedPgPool(() => [])
    await expect(new PgAtomicRecordBackend({ pool: untouched.pool, table: "records", encodeKey: () => "k" }).prune({ ...published, limit: 0 })).rejects.toThrow("Invalid delivery prune spec")
    expect(untouched.calls).toEqual([])
    const broken = createScriptedPgPool(() => { throw new Error("down") })
    await expect(new PgAtomicRecordBackend({ pool: broken.pool, table: "records", encodeKey: () => "k" }).prune(published)).rejects.toThrow("down")
    expect(broken.events.at(-1)).toBe("release")
  })
})

describe("MySQL delivery record prune", () => {
  const respond = (affectedRows: number) => (call: PoolCall) => (call.sql.startsWith("SELECT CAST(TIMESTAMPDIFF") ? [{ now: NOW.getTime() }] : { affectedRows })

  it("deletes a key-ordered batch in a transaction, judged by the database clock", async () => {
    const scripted = createScriptedMySqlPool(respond(2))
    expect(await new MySqlAtomicRecordBackend(scripted.pool as never, "atomic_records", () => "k", { database: "app" }).prune(processed)).toBe(2)
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([
      ["SELECT CAST(TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',UTC_TIMESTAMP(3)) DIV 1000 AS UNSIGNED) now", []],
      ["DELETE FROM `app`.`atomic_records` WHERE record_state=? AND record_processed_at<? ORDER BY record_state, record_processed_at, record_key LIMIT 7", ["processed", "2026-01-09T00:00:00.000Z"]],
    ])
    expect(scripted.events).toEqual(["begin", "commit", "release"])
  })

  it("retries a deadlock and refuses an invalid spec without a query", async () => {
    let failures = 1
    const flaky = createScriptedMySqlPool((call) => { if (call.sql.startsWith("DELETE") && failures-- > 0) throw Object.assign(new Error("deadlock"), { errno: 1213 }); return respond(1)(call) })
    expect(await new MySqlAtomicRecordBackend(flaky.pool as never, "atomic_records", () => "k").prune(published)).toBe(1)
    expect(flaky.events).toEqual(["begin", "rollback", "release", "begin", "commit", "release"])
    const untouched = createScriptedMySqlPool(respond(0))
    await expect(new MySqlAtomicRecordBackend(untouched.pool as never, "atomic_records", () => "k").prune({ ...published, timeField: "processedAt" } as never)).rejects.toThrow("Invalid delivery prune spec")
    expect(untouched.calls).toEqual([])
  })
})

describe("D1 delivery record prune", () => {
  function fakeD1(changes: number | undefined) {
    const prepared: Array<{ sql: string; params: unknown[] }> = []
    const database: D1AtomicDatabase = {
      prepare(sql: string) {
        const entry = { sql: withoutHoldGuard(sql), params: [] as unknown[] }
        prepared.push(entry)
        const statement = {
          bind: (...values: unknown[]) => { entry.params = values; return statement },
          first: async <T>() => ({ now_ms: NOW.getTime() }) as T,
          run: async () => (changes === undefined ? {} : { meta: { changes } }),
        }
        return statement
      },
      batch: async () => [],
    }
    return { database, prepared }
  }

  it("deletes a bounded batch judged by the database clock and re-checks the condition", async () => {
    const { database, prepared } = fakeD1(5)
    expect(await new D1AtomicRecordBackend({ database, table: "atomic_records", encodeKey: () => "k" }).prune(published)).toBe(5)
    const expired = "json_extract(record, '$.state') = ? AND json_extract(record, '$.publishedAt') < ?"
    expect(prepared).toEqual([
      { sql: "SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms", params: [] },
      { sql: `DELETE FROM atomic_records WHERE record_key IN (SELECT record_key FROM atomic_records WHERE ${expired} LIMIT ?) AND ${expired}`, params: ["published", "2026-01-09T00:00:00.000Z", 25, "published", "2026-01-09T00:00:00.000Z"] },
    ])
    expect(await new D1AtomicRecordBackend({ database: fakeD1(undefined).database, table: "atomic_records", encodeKey: () => "k" }).prune(processed)).toBe(0)
  })

  it("refuses an invalid spec without a query", async () => {
    const { database, prepared } = fakeD1(1)
    await expect(new D1AtomicRecordBackend({ database, table: "atomic_records", encodeKey: () => "k" }).prune({ ...processed, ttlMs: 0 })).rejects.toThrow("Invalid delivery prune spec")
    expect(prepared).toEqual([])
  })
})
