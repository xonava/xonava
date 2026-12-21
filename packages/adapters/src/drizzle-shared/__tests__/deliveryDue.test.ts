import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { MAX_DUE_DELIVERY_LIMIT } from "@xonava/core/events"
import { FencedInboxStore, FencedOutboxStore } from "../fencedDeliveryStateMachine"
import { PgAtomicRecordBackend } from "../../drizzle-pg/pgAtomicRecordBackend"
import { MySqlAtomicRecordBackend } from "../../drizzle-mysql/mysqlAtomicBackends"
import { D1AtomicRecordBackend, type D1AtomicDatabase } from "../../drizzle-d1/d1AtomicRecordBackend"
import { createScriptedMySqlPool, createScriptedPgPool } from "../../__tests__/support/scriptedPool"

const NOW = new Date("2026-01-10T00:00:00.000Z")
const SPEC = { nowIso: NOW.toISOString(), limit: 5 }
const record = (id: string) => ({ id })
const backendWith = (listDue?: (spec: unknown) => Promise<unknown[]>) => ({ transactional: true, transact: vi.fn(), read: vi.fn(), ...(listDue ? { listDue } : {}) })

describe("Fenced delivery store due discovery", () => {
  it("validates the arguments, then returns the backend's records in its order", async () => {
    const listDue = vi.fn(async () => [{ key: "a", record: record("a") }, { key: "b", record: record("b") }])
    for (const store of [new FencedOutboxStore(backendWith(listDue) as never), new FencedInboxStore(backendWith(listDue) as never)]) {
      expect(await store.listDue({ limit: 5, now: NOW })).toEqual([record("a"), record("b")])
    }
    expect(listDue).toHaveBeenCalledWith({ limit: 5, nowIso: "2026-01-10T00:00:00.000Z" })
    await new FencedOutboxStore(backendWith(listDue) as never).listDue({ limit: MAX_DUE_DELIVERY_LIMIT })
    expect(listDue).toHaveBeenLastCalledWith({ limit: MAX_DUE_DELIVERY_LIMIT, nowIso: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) })
  })

  it("refuses a bad limit or instant before reaching the backend", async () => {
    const listDue = vi.fn(async () => [])
    const store = new FencedOutboxStore(backendWith(listDue) as never)
    for (const limit of [0, -1, 1.5, MAX_DUE_DELIVERY_LIMIT + 1, Number.NaN]) {
      await expect(store.listDue({ limit })).rejects.toThrow(`Due-delivery discovery limit must be an integer from 1 to ${MAX_DUE_DELIVERY_LIMIT}`)
    }
    await expect(store.listDue({ limit: 1, now: new Date("nope") })).rejects.toThrow("Due-delivery discovery `now` must be a valid Date")
    await expect(store.listDue({ limit: 1, now: "2026-01-01" as never })).rejects.toThrow(ConfigurationError)
    expect(listDue).not.toHaveBeenCalled()
  })

  it("refuses to list due records on a backend that cannot", async () => {
    await expect(new FencedInboxStore(backendWith() as never).listDue({ limit: 1 })).rejects.toThrow("implements no listDue operation")
  })
})

describe("Delivery record backends: listDue statements", () => {
  it("PostgreSQL reads the partial due index in due order", async () => {
    const scripted = createScriptedPgPool(() => ({ rows: [{ record_key: "k1", record: record("1") }] }))
    const rows = await new PgAtomicRecordBackend({ pool: scripted.pool, table: "app.records", encodeKey: () => "k" }).listDue(SPEC)
    expect(rows).toEqual([{ key: "k1", record: record("1") }])
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([[
      "SELECT record_key, record FROM app.records WHERE record->>'state' IN ('pending', 'retry_scheduled') AND COALESCE(record->>'nextAttemptAt', '') <= $1::text ORDER BY COALESCE(record->>'nextAttemptAt', ''), record_key LIMIT $2",
      ["2026-01-10T00:00:00.000Z", 5],
    ]])
  })

  it("MySQL reads one index range per open state and merges them oldest first", async () => {
    const byState: Record<string, unknown[]> = {
      pending: [{ record_key: "p2", record: JSON.stringify(record("p2")), record_next_attempt_at: "" }, { record_key: "p1", record: JSON.stringify(record("p1")), record_next_attempt_at: "" }],
      retry_scheduled: [{ record_key: "r1", record: JSON.stringify(record("r1")), record_next_attempt_at: "2026-01-09T00:00:00.000Z" }, { record_key: "r0", record: JSON.stringify(record("r0")), record_next_attempt_at: "2025-12-01T00:00:00.000Z" }],
    }
    const scripted = createScriptedMySqlPool((call) => byState[String(call.params[0])] ?? [])
    const rows = await new MySqlAtomicRecordBackend(scripted.pool as never, "atomic_records", () => "k", { database: "app" }).listDue({ ...SPEC, limit: 3 })
    expect(rows.map((row) => row.key)).toEqual(["p1", "p2", "r0"])
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([
      ["SELECT record_key,record,record_next_attempt_at FROM `app`.`atomic_records` WHERE record_state=? AND record_next_attempt_at<=? ORDER BY record_next_attempt_at,record_key LIMIT 3", ["pending", "2026-01-10T00:00:00.000Z"]],
      ["SELECT record_key,record,record_next_attempt_at FROM `app`.`atomic_records` WHERE record_state=? AND record_next_attempt_at<=? ORDER BY record_next_attempt_at,record_key LIMIT 3", ["retry_scheduled", "2026-01-10T00:00:00.000Z"]],
    ])
  })

  it("D1 reads the partial due index in due order and parses the records", async () => {
    const prepared: Array<{ sql: string; params: unknown[] }> = []
    const database: D1AtomicDatabase = {
      prepare(sql: string) {
        const entry = { sql, params: [] as unknown[] }
        prepared.push(entry)
        const statement = { bind: (...values: unknown[]) => { entry.params = values; return statement }, all: async <T>() => ({ results: [{ record_key: "k1", record: JSON.stringify(record("1")) }] }) as T, first: async () => null, run: async () => ({}) }
        return statement as never
      },
      batch: async () => [],
    }
    expect(await new D1AtomicRecordBackend({ database, table: "records", encodeKey: () => "k" }).listDue(SPEC)).toEqual([{ key: "k1", record: record("1") }])
    expect(prepared).toEqual([{
      sql: "SELECT record_key, record FROM records WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled') AND COALESCE(json_extract(record, '$.nextAttemptAt'), '') <= ? ORDER BY COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key LIMIT ?",
      params: ["2026-01-10T00:00:00.000Z", 5],
    }])
  })
})
