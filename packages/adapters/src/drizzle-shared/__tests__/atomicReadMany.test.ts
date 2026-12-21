import { describe, expect, it, vi } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { FencedOutboxStore } from "../fencedDeliveryStateMachine"
import { resolveDeleteCap } from "../deleteCap"
import { PgAtomicRecordBackend } from "../../drizzle-pg/pgAtomicRecordBackend"
import { MySqlAtomicRecordBackend } from "../../drizzle-mysql/mysqlAtomicBackends"
import { D1AtomicRecordBackend, type D1AtomicDatabase } from "../../drizzle-d1/d1AtomicRecordBackend"
import { createScriptedMySqlPool, createScriptedPgPool } from "../../__tests__/support/scriptedPool"

const encodeKey = (key: string) => `k:${key}`

describe("readMany on the atomic record backends", () => {
  it("pg: one statement with a placeholder per key, results in key order, null for missing", async () => {
    const scripted = createScriptedPgPool(() => [{ record_key: "k:b", record: { n: 2 } }, { record_key: "k:a", record: { n: 1 } }])
    const backend = new PgAtomicRecordBackend<string, { n: number }>({ pool: scripted.pool, table: "records", encodeKey })
    expect(await backend.readMany(["a", "missing", "b"])).toEqual([{ n: 1 }, null, { n: 2 }])
    expect(scripted.calls).toHaveLength(1)
    expect(scripted.calls[0]!.sql).toBe("SELECT record_key, record FROM records WHERE record_key IN ($1, $2, $3)")
    expect(scripted.calls[0]!.params).toEqual(["k:a", "k:missing", "k:b"])
    expect(scripted.events.at(-1)).toBe("release")
  })

  it("pg: an empty batch issues no statement and does not connect", async () => {
    const scripted = createScriptedPgPool(() => [])
    const backend = new PgAtomicRecordBackend<string, unknown>({ pool: scripted.pool, table: "records", encodeKey })
    expect(await backend.readMany([])).toEqual([])
    expect(scripted.calls).toHaveLength(0)
  })

  it("mysql: one IN (?) statement, key order, null for missing, empty makes no call", async () => {
    const scripted = createScriptedMySqlPool(() => [{ record_key: "k:b", record: { n: 2 } }, { record_key: "k:a", record: JSON.stringify({ n: 1 }) }])
    const backend = new MySqlAtomicRecordBackend<string, { n: number }>(scripted.pool as never, "records", encodeKey)
    expect(await backend.readMany(["a", "x", "b"])).toEqual([{ n: 1 }, null, { n: 2 }])
    expect(scripted.calls).toHaveLength(1)
    expect(scripted.calls[0]!.sql).toMatch(/SELECT record_key,record FROM .*records.* WHERE record_key IN \(\?\)$/)
    expect(scripted.calls[0]!.params).toEqual([["k:a", "k:x", "k:b"]])
    expect(scripted.events.at(-1)).toBe("release")
    expect(await backend.readMany([])).toEqual([])
    expect(scripted.calls).toHaveLength(1)
  })

  it("d1: chunks of 90 keys, order and nulls preserved across chunks", async () => {
    const statements: { sql: string; binds: unknown[] }[] = []
    const database = {
      prepare(sql: string) {
        const entry = { sql, binds: [] as unknown[] }
        statements.push(entry)
        const statement = {
          bind(...values: unknown[]) { entry.binds = values; return statement },
          all: async () => ({ results: entry.binds.filter((key) => key !== "k:k5").map((key) => ({ record_key: key as string, record: JSON.stringify({ key }) })) }),
          first: async () => null,
          run: async () => ({}),
        }
        return statement
      },
      batch: async () => [],
    } as unknown as D1AtomicDatabase
    const backend = new D1AtomicRecordBackend<string, { key: string }>({ database, table: "records", encodeKey })
    const keys = Array.from({ length: 181 }, (_, index) => `k${index}`)
    const result = await backend.readMany(keys)
    expect(statements.map((entry) => entry.binds.length)).toEqual([90, 90, 1])
    expect(statements[0]!.sql).toBe(`SELECT record_key, record FROM records WHERE record_key IN (${Array(90).fill("?").join(", ")})`)
    expect(result).toHaveLength(181)
    expect(result[5]).toBeNull()
    expect(result[0]).toEqual({ key: "k:k0" })
    expect(result[180]).toEqual({ key: "k:k180" })
    statements.length = 0
    expect(await backend.readMany([])).toEqual([])
    expect(statements).toHaveLength(0)
  })

  it("d1: a statement that cannot list rows is refused", async () => {
    const database = { prepare: () => { const s = { bind: () => s, first: async () => null, run: async () => ({}) }; return s }, batch: async () => [] } as unknown as D1AtomicDatabase
    await expect(new D1AtomicRecordBackend<string, unknown>({ database, table: "records", encodeKey }).readMany(["a"])).rejects.toThrow("cannot list rows")
  })
})

describe("FencedOutboxStore.getMany", () => {
  const keys = [{ scope: "s", key: "a" }, { scope: "s", key: "b" }] as never[]
  it("uses one backend readMany when present", async () => {
    const readMany = vi.fn(async () => [{ id: "a" }, null])
    const read = vi.fn()
    const store = new FencedOutboxStore({ transactional: true, transact: vi.fn(), read, readMany } as never)
    expect(await store.getMany(keys)).toEqual([{ id: "a" }, null])
    expect(readMany).toHaveBeenCalledWith(keys)
    expect(read).not.toHaveBeenCalled()
  })
  it("falls back to one read per key, in order, when the backend has no readMany", async () => {
    const read = vi.fn(async (key: { key: string }) => (key.key === "a" ? { id: "a" } : null))
    const store = new FencedOutboxStore({ transactional: true, transact: vi.fn(), read } as never)
    expect(await store.getMany(keys)).toEqual([{ id: "a" }, null])
    expect(read).toHaveBeenCalledTimes(2)
  })
  it("returns an empty array for an empty batch without touching the backend", async () => {
    const read = vi.fn(); const readMany = vi.fn()
    expect(await new FencedOutboxStore({ transactional: true, transact: vi.fn(), read, readMany } as never).getMany([])).toEqual([])
    expect(read).not.toHaveBeenCalled(); expect(readMany).not.toHaveBeenCalled()
  })
})

describe("resolveDeleteCap", () => {
  it("passes undefined and positive safe integers through", () => {
    expect(resolveDeleteCap("E", undefined)).toBeUndefined()
    expect(resolveDeleteCap("E", 1)).toBe(1)
    expect(resolveDeleteCap("E", 500)).toBe(500)
  })
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("refuses %s", (value) => {
    expect(() => resolveDeleteCap("Widget", value)).toThrow(ValidationError)
    expect(() => resolveDeleteCap("Widget", value)).toThrow(/Widget/)
  })
})
