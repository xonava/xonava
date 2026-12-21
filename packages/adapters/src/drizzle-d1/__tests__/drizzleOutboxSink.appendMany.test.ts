import { describe, expect, it } from "vitest"
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/events"
import { DrizzleOutboxSink } from "../drizzleOutboxSink"
import { fingerprintOutboxRecord } from "../../drizzle-shared/outbox"
import { createScriptedDb, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const table = sqliteTable("outbox_events", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(),
  eventFingerprint: text("event_fingerprint"), eventType: text("event_type").notNull(), payload: text("payload").notNull(),
}, (t) => [uniqueIndex("outbox_idempotency_unique").on(t.idempotencyScope, t.idempotencyKey)])
const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = "fscope:v1:eyJraW5kIjoidGVuYW50IiwidGVuYW50SWQiOiJ0MSJ9" as never
const rec = (id: string, key: string, payload: unknown = { id }): OutboxRecord => ({ kind: "internal", id, type: "item.created", version: 1, tenantId: "t1", scope, scopeId, aggregateType: "item", aggregateId: id, payload, idempotencyKey: key, occurredAt: new Date(0) }) as OutboxRecord
const map = (record: OutboxRecord) => ({ eventType: record.type, payload: JSON.stringify(record.payload) })
const inserts = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "insert")
const selects = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "select")
const fp = (record: OutboxRecord) => fingerprintOutboxRecord(record)

describe("D1 DrizzleOutboxSink.appendMany", () => {
  it("does nothing for an empty batch", async () => {
    const scripted = createScriptedDb("sqlite", () => [])
    await new DrizzleOutboxSink(scripted.db as never, table, map).appendMany([])
    expect(scripted.ops).toEqual([])
  })

  it("inserts the batch in one statement, in order, returning the ids, and reads nothing when every row went in", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2")]
    const scripted = createScriptedDb("sqlite", (op) => (op.kind === "insert" ? batch.map((entry) => ({ id: entry.id })) : []))
    await new DrizzleOutboxSink(scripted.db as never, table, map).appendMany(batch)
    expect(scripted.ops).toHaveLength(1)
    const [insert] = scripted.ops
    expect(insert).toMatchObject({ kind: "insert", conflictDoNothing: true, returning: true })
    expect(Object.keys(insert!.returningFields as object)).toEqual(["id"])
    expect((insert!.values as Record<string, unknown>[]).map((row) => [row.id, row.idempotencyScope, row.idempotencyKey, row.eventFingerprint])).toEqual([["a", scopeId, "k1", await fp(batch[0]!)], ["b", scopeId, "k2", await fp(batch[1]!)]])
  })

  it("splits a batch under D1's bound-parameter limit and keeps the order across statements", async () => {
    const batch = Array.from({ length: 25 }, (_, index) => rec(`r${index}`, `k${index}`))
    const scripted = createScriptedDb("sqlite", (op) => (op.kind === "insert" ? (op.values as { id: string }[]).map((row) => ({ id: row.id })) : []))
    await new DrizzleOutboxSink(scripted.db as never, table, map).appendMany(batch)
    const sizes = inserts(scripted.ops).map((op) => (op.values as unknown[]).length)
    const columns = Object.keys((inserts(scripted.ops)[0]!.values as Record<string, unknown>[])[0]!).length
    expect(sizes.every((size) => size * columns <= 90)).toBe(true)
    expect(sizes.length).toBeGreaterThan(1)
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(25)
    expect(inserts(scripted.ops).flatMap((op) => (op.values as { id: string }[]).map((row) => row.id))).toEqual(batch.map((entry) => entry.id))
  })

  it("reads once for the skipped rows, by scope and key, and accepts a replay with the same fingerprint", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2")]
    const stored = [{ idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: await fp(batch[1]!) }]
    const scripted = createScriptedDb("sqlite", (op) => (op.kind === "insert" ? [{ id: "a" }] : stored))
    await new DrizzleOutboxSink(scripted.db as never, table, map).appendMany(batch)
    expect(selects(scripted.ops)).toHaveLength(1)
    expect(selects(scripted.ops)[0]!.where).toEqual({ sql: '("outbox_events"."idempotency_scope" = ? and "outbox_events"."idempotency_key" = ?)', params: [scopeId, "k2"] })
    expect(selects(scripted.ops)[0]!.limit).toBe(1)
  })

  it("refuses a different fingerprint, a missing stored row, and a repeat inside the batch that differs from the first", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2", { other: 1 })]
    const run = (stored: unknown[], inserted: unknown[] = []) => new DrizzleOutboxSink(createScriptedDb("sqlite", (op) => (op.kind === "insert" ? inserted : stored)).db as never, table, map).appendMany(batch)
    const good = { idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await fp(batch[0]!) }
    await expect(run([good, { idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: "someone-else" }])).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(run([good])).rejects.toThrow("Outbox conflict row disappeared")
    await expect(run([good, { idempotencyScope: "other", idempotencyKey: "k2", eventFingerprint: "x" }])).rejects.toThrow("Outbox conflict row disappeared")
    const first = rec("a", "k1")
    const stored = [{ idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await fp(first) }]
    const repeat = (second: OutboxRecord) => new DrizzleOutboxSink(createScriptedDb("sqlite", (op) => (op.kind === "insert" ? [{ id: "a" }] : stored)).db as never, table, map).appendMany([first, second])
    await expect(repeat(rec("b", "k1", { other: 1 }))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(repeat(rec("a", "k1"))).resolves.toBeUndefined()
    await expect(repeat(rec("a", "k1", { other: 2 }))).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("validates before writing and requires onConflictDoNothing", async () => {
    const scripted = createScriptedDb("sqlite", () => [])
    await expect(new DrizzleOutboxSink(scripted.db as never, table, map).appendMany([rec("a", "k1"), { ...rec("b", "k2"), scopeId: "fscope:v1:forged" as never }])).rejects.toThrow("scope identity does not match")
    expect(scripted.ops).toEqual([])
    const db = { insert: () => ({ values: () => ({}) }) }
    await expect(new DrizzleOutboxSink(db as never, table, map).appendMany([rec("a", "k1")])).rejects.toThrow(new ConfigurationError("D1 outbox requires Drizzle onConflictDoNothing support"))
  })
})
