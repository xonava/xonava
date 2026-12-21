import { describe, expect, it } from "vitest"
import { mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/events"
import { DrizzleMySqlOutboxSink } from "../drizzleOutboxSink"
import { fingerprintOutboxRecord } from "../../drizzle-shared/outbox"
import { createScriptedDb, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const table = mysqlTable("outbox", { id: varchar("id", { length: 64 }), idempotencyScope: varchar("idempotency_scope", { length: 255 }), idempotencyKey: varchar("idempotency_key", { length: 255 }), eventFingerprint: varchar("event_fingerprint", { length: 255 }) })
const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = "fscope:v1:eyJraW5kIjoidGVuYW50IiwidGVuYW50SWQiOiJ0MSJ9" as never
const rec = (id: string, key: string, payload: unknown = { id }): OutboxRecord => ({ kind: "internal", id, type: "item.created", version: 1, tenantId: "t1", scope, scopeId, aggregateType: "item", aggregateId: id, payload, idempotencyKey: key, occurredAt: new Date(0) }) as OutboxRecord
const mapper = () => ({})
const inserts = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "insert")
const selects = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "select")
const fp = (record: OutboxRecord) => fingerprintOutboxRecord(record)

describe("MySQL DrizzleMySqlOutboxSink.appendMany", () => {
  it("does nothing for an empty batch", async () => {
    const scripted = createScriptedDb("mysql", () => [])
    await new DrizzleMySqlOutboxSink(scripted.db as never, table, mapper).appendMany([])
    expect(scripted.ops).toEqual([])
  })

  it("inserts the batch in one statement that keeps an existing row, then reads the batch's rows once and checks each fingerprint", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2")]
    const stored = [{ idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: await fp(batch[1]!) }, { idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await fp(batch[0]!) }]
    const scripted = createScriptedDb("mysql", (op) => (op.kind === "select" ? stored : undefined))
    await new DrizzleMySqlOutboxSink(scripted.db as never, table, mapper).appendMany(batch)
    expect(scripted.ops.map((op) => op.kind)).toEqual(["insert", "select"])
    const [insert] = inserts(scripted.ops)
    expect(insert!.conflictUpdate).toBeDefined()
    expect((insert!.values as Record<string, unknown>[]).map((row) => [row.id, row.idempotencyScope, row.idempotencyKey, row.eventFingerprint])).toEqual([["a", scopeId, "k1", await fp(batch[0]!)], ["b", scopeId, "k2", await fp(batch[1]!)]])
    expect(selects(scripted.ops)[0]!.where).toEqual({ sql: '(("outbox"."idempotency_scope" = ? and "outbox"."idempotency_key" = ?) or ("outbox"."idempotency_scope" = ? and "outbox"."idempotency_key" = ?))'.replaceAll('"', "`"), params: [scopeId, "k1", scopeId, "k2"] })
  })

  it("refuses a different fingerprint, a row that is not there, and a repeat that differs from the first record of its key", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2", { other: 1 })]
    const good = { idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await fp(batch[0]!) }
    const run = (stored: unknown[]) => new DrizzleMySqlOutboxSink(createScriptedDb("mysql", (op) => (op.kind === "select" ? stored : undefined)).db as never, table, mapper).appendMany(batch)
    await expect(run([good, { idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: "someone-else" }])).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(run([good])).rejects.toThrow("MySQL outbox conflict row disappeared")
    await expect(run([good, { idempotencyScope: "other", idempotencyKey: "k2", eventFingerprint: "x" }])).rejects.toThrow("MySQL outbox conflict row disappeared")
    const first = rec("a", "k1")
    const stored = [{ idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await fp(first) }]
    const repeat = (second: OutboxRecord) => new DrizzleMySqlOutboxSink(createScriptedDb("mysql", (op) => (op.kind === "select" ? stored : undefined)).db as never, table, mapper).appendMany([first, second])
    await expect(repeat(rec("b", "k1", { other: 1 }))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(repeat(rec("b", "k1"))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(repeat(rec("a", "k1"))).resolves.toBeUndefined()
  })

  it("validates every record before writing and requires the identity columns", async () => {
    const scripted = createScriptedDb("mysql", () => [])
    await expect(new DrizzleMySqlOutboxSink(scripted.db as never, table, mapper).appendMany([rec("a", "k1"), { ...rec("b", "k2"), scopeId: "fscope:v1:forged" as never }])).rejects.toThrow()
    expect(scripted.ops).toEqual([])
    const bare = mysqlTable("outbox", { id: varchar("id", { length: 64 }) })
    await expect(new DrizzleMySqlOutboxSink(scripted.db as never, bare, mapper).appendMany([rec("a", "k1")])).rejects.toThrow(ConfigurationError)
  })
})
