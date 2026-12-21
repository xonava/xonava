import { describe, expect, it, vi } from "vitest"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { pgTable, text as pgText, timestamp } from "drizzle-orm/pg-core"
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { createDrizzlePgOutboxTableRetention } from "../../drizzle-pg/drizzleOutboxSink"
import { createDrizzleMySqlOutboxTableRetention } from "../../drizzle-mysql/drizzleOutboxSink"
import { createDrizzleD1OutboxTableRetention } from "../../drizzle-d1/drizzleOutboxSink"
import { createScriptedDb } from "../../__tests__/support/scriptedDb"

const pgOutbox = pgTable("outbox", { id: pgText("id"), idempotencyScope: pgText("idempotency_scope"), createdAt: timestamp("created_at") })
const row = (id: string, scope = "s1") => ({ id, idempotencyScope: scope, createdAt: new Date(0) })
const state = (states: Record<string, OutboxDeliveryRecord["state"] | undefined>) => ({
  get: vi.fn(async (key: OutboxDeliveryKey) => (states[key.messageId] === undefined ? null : ({ state: states[key.messageId] } as OutboxDeliveryRecord))),
})

describe("outbox table retention", () => {
  it("deletes only the old rows whose message is published, re-checking the age, and counts the rest", async () => {
    const delivery = state({ a: "published", b: "pending", c: "dead_lettered", e: "published" })
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? [row("a"), row("b"), row("c"), row("d"), row("e")] : { rowCount: 2 }))
    expect(await createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery }).prune({ olderThanMs: 60_000, limit: 5 })).toEqual({ deleted: 2, undelivered: 3 })
    const [select, remove] = scripted.ops
    const aged = "\"outbox\".\"created_at\" < now() - ($1 * interval '1 millisecond')"
    expect(select).toMatchObject({ kind: "select", limit: 5, where: { sql: aged, params: [60_000] }, orderBy: { sql: "\"outbox\".\"created_at\" asc, \"outbox\".\"id\" asc" } })
    expect(remove!.where).toEqual({ sql: "(\"outbox\".\"id\" in ($1, $2) and \"outbox\".\"created_at\" < now() - ($3 * interval '1 millisecond'))", params: ["a", "e", 60_000] })
    expect(delivery.get.mock.calls.map(([key]) => key)).toEqual(["a", "b", "c", "d", "e"].map((messageId) => ({ messageId, scopeId: "s1" })))
    expect(scripted.ops).toHaveLength(2)
  })

  it("deletes nothing when no old row is proven delivered, and defaults the limit", async () => {
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? [row("a")] : { rowCount: 9 }))
    expect(await createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery: state({}) }).prune({ olderThanMs: 1 })).toEqual({ deleted: 0, undelivered: 1 })
    expect(scripted.ops.map((op) => op.kind)).toEqual(["select"])
    expect(scripted.ops[0]!.limit).toBe(1000)
  })

  it("checks deliveries in batches of sixteen and keeps their order", async () => {
    const ids = Array.from({ length: 33 }, (_, index) => `m${index}`)
    let running = 0
    let peak = 0
    const delivery = {
      get: vi.fn(async (key: OutboxDeliveryKey) => {
        running++
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 1))
        running--
        return { state: Number(key.messageId.slice(1)) % 2 === 0 ? "published" : "pending" } as OutboxDeliveryRecord
      }),
    }
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? ids.map((id) => row(id)) : { rowCount: 17 }))
    expect(await createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery }).prune({ olderThanMs: 1 })).toEqual({ deleted: 17, undelivered: 16 })
    expect(peak).toBe(16)
    expect(scripted.ops[1]!.where!.params.slice(0, -1)).toEqual(ids.filter((_, index) => index % 2 === 0))
  })

  it("checks a page with one getMany read when the store has it, and agrees with the per-row path", async () => {
    const ids = Array.from({ length: 40 }, (_, index) => `m${index}`)
    const states: Record<string, OutboxDeliveryRecord["state"]> = Object.fromEntries(ids.map((id, index) => [id, index % 3 === 0 ? "published" : "pending"]))
    const perRow = state(states)
    const getMany = vi.fn(async (keys: readonly OutboxDeliveryKey[]) => keys.map((key) => ({ state: states[key.messageId] }) as OutboxDeliveryRecord))
    const run = async (delivery: Parameters<typeof createDrizzlePgOutboxTableRetention>[2]["delivery"]) => {
      const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? ids.map((id) => row(id)) : { rowCount: 14 }))
      const result = await createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery }).prune({ olderThanMs: 1 })
      return { result, deleted: scripted.ops[1]!.where!.params.slice(0, -1) }
    }
    const batched = await run({ get: perRow.get, getMany })
    expect(getMany).toHaveBeenCalledTimes(1)
    expect(getMany.mock.calls[0]![0]).toHaveLength(40)
    expect(perRow.get).not.toHaveBeenCalled()
    expect(batched).toEqual(await run(perRow))
    expect(batched.result).toEqual({ deleted: 14, undelivered: 26 })
  })

  it("reads only the id, scope and age columns for the default key, and every column for a custom key", async () => {
    const wide = pgTable("outbox", { id: pgText("id"), idempotencyScope: pgText("idempotency_scope"), createdAt: timestamp("created_at"), payload: pgText("payload") })
    const lean = createScriptedDb("pg", () => [])
    await createDrizzlePgOutboxTableRetention(lean.db as never, wide, { delivery: state({}) }).prune({ olderThanMs: 1 })
    expect(Object.keys(lean.ops[0]!.fields as object)).toEqual(["id", "createdAt", "idempotencyScope", "createdAtExact"])
    const full = createScriptedDb("pg", () => [])
    await createDrizzlePgOutboxTableRetention(full.db as never, wide, { delivery: state({}), deliveryKey: (r) => ({ messageId: String(r.id), scopeId: "s" as never }) }).prune({ olderThanMs: 1 })
    expect(Object.keys(full.ops[0]!.fields as object)).toEqual(["id", "idempotencyScope", "createdAt", "payload", "createdAtExact"])
  })

  it("resumes after the last row it examined while pages are full, and starts over once it reaches the end", async () => {
    const exact = (id: string) => ({ ...row(id), createdAtExact: "1970-01-01 00:00:00.000123+00" })
    const pages = [[exact("a"), exact("b")], [exact("c"), exact("d")], [exact("e")], [exact("a"), exact("b")]]
    let call = 0
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? pages[call++]! : { rowCount: 0 }))
    const retention = createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery: state({}) })
    for (let i = 0; i < 4; i++) await retention.prune({ olderThanMs: 1, limit: 2 })
    const wheres = scripted.ops.filter((op) => op.kind === "select").map((op) => op.where!.sql)
    expect(wheres[0]).not.toContain("\"id\" >")
    expect(wheres[1]).toContain("\"outbox\".\"id\" > $")
    expect(wheres[2]).toContain("\"outbox\".\"id\" > $")
    expect(wheres[3]).not.toContain("\"id\" >")
    expect(scripted.ops.filter((op) => op.kind === "select")[1]!.where!.params.slice(1)).toEqual(["1970-01-01 00:00:00.000123+00", "1970-01-01 00:00:00.000123+00", "b"])
    // The resume point is the exact text of the timestamp, cast back in SQL: a Date would drop the microseconds.
    expect(wheres[1]).toContain("::timestamp")
  })

  it("uses a custom delivery key, and requires one without an idempotencyScope column", async () => {
    const bare = pgTable("outbox", { id: pgText("id"), tenant: pgText("tenant"), createdAt: timestamp("created_at") })
    expect(() => createDrizzlePgOutboxTableRetention({} as never, bare, { delivery: state({}) })).toThrow(new ConfigurationError("PostgreSQL outbox table retention requires an idempotencyScope column or a deliveryKey option"))
    const delivery = state({ x: "published" })
    const scripted = createScriptedDb("pg", (op) => (op.kind === "select" ? [{ id: "x", tenant: "t9" }] : { rowCount: 1 }))
    const deliveryKey = vi.fn((stored: Record<string, unknown>) => ({ messageId: String(stored.id), scopeId: `tenant:${String(stored.tenant)}` }) as OutboxDeliveryKey)
    expect(await createDrizzlePgOutboxTableRetention(scripted.db as never, bare, { delivery, deliveryKey }).prune({ olderThanMs: 1 })).toEqual({ deleted: 1, undelivered: 0 })
    expect(delivery.get).toHaveBeenCalledWith({ messageId: "x", scopeId: "tenant:t9" })
  })

  it("requires id and createdAt columns and validates before querying", async () => {
    const message = (label: string) => new ConfigurationError(`${label} outbox table retention requires id and createdAt columns`)
    expect(() => createDrizzlePgOutboxTableRetention({} as never, pgTable("o", { idempotencyScope: pgText("s"), createdAt: timestamp("c") }), { delivery: state({}) })).toThrow(message("PostgreSQL"))
    expect(() => createDrizzleMySqlOutboxTableRetention({} as never, mysqlTable("o", { id: varchar("id", { length: 9 }), idempotencyScope: varchar("s", { length: 9 }) }), { delivery: state({}) })).toThrow(message("MySQL"))
    expect(() => createDrizzleD1OutboxTableRetention({} as never, sqliteTable("o", { idempotencyScope: text("s"), createdAt: text("c") }), { delivery: state({}) })).toThrow(message("D1"))
    const scripted = createScriptedDb("pg", () => [])
    await expect(createDrizzlePgOutboxTableRetention(scripted.db as never, pgOutbox, { delivery: state({}) }).prune({ olderThanMs: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(scripted.ops).toEqual([])
  })

  it("compares the age by each database's clock", async () => {
    const mysqlOutbox = mysqlTable("outbox", { id: varchar("id", { length: 9 }), idempotencyScope: varchar("s", { length: 9 }), createdAt: datetime("created_at", { fsp: 3 }) })
    const mysql = createScriptedDb("mysql", (op) => (op.kind === "select" ? [row("a")] : [{ affectedRows: 1 }, undefined]))
    expect(await createDrizzleMySqlOutboxTableRetention(mysql.db as never, mysqlOutbox, { delivery: state({ a: "published" }) }).prune({ olderThanMs: 5 })).toEqual({ deleted: 1, undelivered: 0 })
    expect(mysql.ops[0]!.where).toEqual({ sql: "`outbox`.`created_at`<TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3))", params: [-5] })
    const d1Outbox = sqliteTable("outbox", { id: text("id"), idempotencyScope: text("s"), createdAt: integer("created_at", { mode: "timestamp_ms" }) })
    const d1 = createScriptedDb("sqlite", (op) => (op.kind === "select" ? [row("a")] : { meta: { changes: 1 } }))
    expect(await createDrizzleD1OutboxTableRetention(d1.db as never, d1Outbox, { delivery: state({ a: "published" }) }).prune({ olderThanMs: 5 })).toEqual({ deleted: 1, undelivered: 0 })
    expect(d1.ops[0]!.where).toEqual({ sql: "\"outbox\".\"created_at\" < CAST((julianday('now') - 2440587.5) * 86400000 + ? AS INTEGER)", params: [-5] })
    const odd = sqliteTable("outbox", { id: text("id"), idempotencyScope: text("s"), createdAt: integer("created_at", { mode: "boolean" }) })
    await expect(createDrizzleD1OutboxTableRetention(createScriptedDb("sqlite", () => []).db as never, odd, { delivery: state({}) }).prune({ olderThanMs: 5 })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("D1 outbox table retention requires a text, integer or timestamp createdAt column") }))
  })
})
