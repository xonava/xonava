import { describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConfigurationError, Predicate } from "@xonava/core/domain"
import { createDrizzleD1AssertionRetention } from "@xonava/adapters/drizzle-d1"
import { createFakeD1 } from "../../__tests__/support/fakeD1"
import { SCHEMA, setup } from "./sqliteFixture"

const HOUR = 3_600_000
// The shipped guard table after migration 0012 (no primary key; created_at_ms is the only addition).
const guards = sqliteTable("dx_guards", { scope: text("scope"), key: text("key"), fingerprint: text("fingerprint"), token: text("token"), expectedAffectedRows: integer("expected_affected_rows"), actualAffectedRows: integer("actual_affected_rows"), createdAtMs: integer("created_at_ms") })
const GUARD_DDL = "CREATE TABLE dx_guards (scope TEXT, key TEXT, fingerprint TEXT, token TEXT, expected_affected_rows INTEGER, actual_affected_rows INTEGER, created_at_ms INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows))"

function fixture() {
  const d1 = createFakeD1([...SCHEMA, GUARD_DDL])
  const db = drizzle(d1 as never)
  const retention = createDrizzleD1AssertionRetention(db as never, guards)
  const now = (d1.sqlite.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS t").get() as { t: number }).t
  const insert = (key: string, createdAtMs: number | null) => d1.sqlite.prepare("INSERT INTO dx_guards (scope, key, fingerprint, token, created_at_ms) VALUES ('__mutation__', ?, '', '', ?)").run(key, createdAtMs)
  const keys = () => (d1.sqlite.prepare("SELECT key FROM dx_guards ORDER BY key").all() as { key: string }[]).map((row) => row.key)
  return { d1, db, retention, now, insert, keys }
}

describe("D1 assertion retention on a real SQLite engine", () => {
  it("deletes guard rows older than the window, prunes never-stamped rows, and keeps recent ones", async () => {
    const { retention, now, insert, keys } = fixture()
    insert("old-a", now - 3 * HOUR)
    insert("old-b", now - 2 * HOUR)
    insert("legacy", null)
    insert("recent", now - 10 * 60_000)
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 3 })
    expect(keys()).toEqual(["recent"])
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0 })
  })

  it("deletes at most limit rows per call and drains in bounded steps", async () => {
    const { retention, now, insert, keys } = fixture()
    for (const key of ["a", "b", "c", "d", "e"]) insert(key, now - 2 * HOUR)
    expect(await retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2 })
    expect(keys()).toHaveLength(3)
    expect(await retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2 })
    expect(await retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 1 })
    expect(keys()).toEqual([])
  })

  it("never deletes a row that is younger than the window, however many calls overlap", async () => {
    const { retention, now, insert, keys } = fixture()
    for (let index = 0; index < 12; index++) insert(`old-${index}`, now - 2 * HOUR)
    insert("in-flight", now)
    const results = await Promise.all(Array.from({ length: 4 }, () => retention.prune({ olderThanMs: HOUR, limit: 5 })))
    expect(results.reduce((sum, result) => sum + result.deleted, 0)).toBe(12)
    expect(keys()).toEqual(["in-flight"])
  })

  it("refuses an invalid request without deleting anything", async () => {
    const { retention, now, insert, keys } = fixture()
    insert("old", now - 2 * HOUR)
    for (const request of [{ olderThanMs: 0 }, { olderThanMs: 1.5 }, { olderThanMs: HOUR, limit: 0 }]) {
      await expect(retention.prune(request as never)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    }
    expect(keys()).toEqual(["old"])
  })

  it("requires a createdAtMs column and an integer-typed one", () => {
    const db = drizzle(createFakeD1([]) as never) as never
    expect(() => createDrizzleD1AssertionRetention(db, sqliteTable("no_stamp", { key: text("key") }))).toThrow(new ConfigurationError("D1 assertion retention requires a createdAtMs column"))
    expect(() => createDrizzleD1AssertionRetention(db, sqliteTable("text_stamp", { createdAtMs: text("created_at_ms") }))).toThrow(new ConfigurationError("D1 assertion retention requires an integer createdAtMs column (epoch milliseconds)"))
  })

  it("stamps the guard row of a committed mutation batch with the database clock, and a rolled-back batch leaves none", async () => {
    const { provider, count, rows, d1 } = await setup()
    const encoder = provider.createTenantScopedCommandEncoder("t1")
    const update = (id: string) => encoder.encode({ kind: "update", entity: "DxItem", filter: Predicate.eq("id", id), values: { name: "B" }, expectedVersion: 1, expectedAffectedRows: 1 } as never)
    await expect(provider.executeAtomicBatch({ items: [{ kind: "command", command: update("missing") }] })).rejects.toThrow()
    expect(count("dx_assertions")).toBe(0)
    const before = dbNow(d1)
    await provider.executeAtomicBatch({ items: [{ kind: "command", command: update("a") }] })
    const after = dbNow(d1)
    const written = rows("SELECT scope, expected_affected_rows AS e, actual_affected_rows AS a, created_at_ms AS t FROM dx_assertions") as { scope: string; e: number; a: number; t: number }[]
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ scope: "__mutation__", e: 1, a: 1 })
    expect(Number.isInteger(written[0]!.t)).toBe(true)
    expect(written[0]!.t).toBeGreaterThanOrEqual(before)
    expect(written[0]!.t).toBeLessThanOrEqual(after)
  })

  it("stamps the guard row of an idempotency commit with the database clock", async () => {
    const { provider, rows, d1 } = await setup()
    d1.sqlite.exec("INSERT INTO dx_idempotency (id, scope, key, fingerprint, token, status) VALUES ('i1','s','k','fp','tok','in-progress')")
    const before = dbNow(d1)
    await provider.executeAtomicBatch({ items: [{ kind: "idempotency", commit: { scope: "s", key: "k", fingerprint: "fp", token: "tok" } }] } as never)
    const after = dbNow(d1)
    const written = rows("SELECT scope, key, expected_affected_rows AS e, created_at_ms AS t FROM dx_assertions") as { scope: string; key: string; e: number | null; t: number }[]
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ scope: "s", key: "k", e: null })
    expect(written[0]!.t).toBeGreaterThanOrEqual(before)
    expect(written[0]!.t).toBeLessThanOrEqual(after)
  })
})

function dbNow(d1: { sqlite: { prepare(sql: string): { get(): unknown } } }): number {
  return (d1.sqlite.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS t").get() as { t: number }).t
}
