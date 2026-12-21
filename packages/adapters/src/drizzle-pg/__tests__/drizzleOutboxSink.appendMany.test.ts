import { describe, expect, it } from "vitest"
import { pgTable, text } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/events"
import { DrizzleOutboxSink, computeOutboxFingerprint } from "../drizzleOutboxSink"
import { createScriptedDb, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const dual = pgTable("outbox_events", { id: text("id"), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope"), idempotencyKey: text("idempotency_key"), eventFingerprint: text("event_fingerprint") })
const tenantOnly = pgTable("outbox_events", { id: text("id"), tenantId: text("tenant_id"), idempotencyKey: text("idempotency_key"), eventFingerprint: text("event_fingerprint") })
const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = "fscope:v1:eyJraW5kIjoidGVuYW50IiwidGVuYW50SWQiOiJ0MSJ9" as never
const rec = (id: string, key: string, payload: unknown = { id }): OutboxRecord => ({ kind: "internal", id, type: "item.created", version: 1, tenantId: "t1", scope, scopeId, aggregateType: "item", aggregateId: id, payload, idempotencyKey: key, occurredAt: new Date(0) }) as OutboxRecord
const mapper = () => ({})
const inserts = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "insert")
const selects = (ops: ScriptedOp[]) => ops.filter((op) => op.kind === "select")

describe("PostgreSQL DrizzleOutboxSink.appendMany", () => {
  it("does nothing for an empty batch", async () => {
    const scripted = createScriptedDb("pg", () => [])
    await new DrizzleOutboxSink(scripted.db as never, dual, mapper).appendMany([])
    expect(scripted.ops).toEqual([])
  })

  it("inserts the whole batch in one statement, in order, returning the ids, and reads nothing when every row went in", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2"), rec("c", "k3")]
    const scripted = createScriptedDb("pg", (op) => (op.kind === "insert" ? batch.map((entry) => ({ id: entry.id })) : []))
    await new DrizzleOutboxSink(scripted.db as never, dual, mapper).appendMany(batch)
    expect(scripted.ops).toHaveLength(1)
    const [insert] = scripted.ops
    expect(insert).toMatchObject({ kind: "insert", conflictDoNothing: true, returning: true })
    expect(Object.keys(insert!.returningFields as object)).toEqual(["id"])
    const rows = insert!.values as Record<string, unknown>[]
    expect(rows.map((row) => [row.id, row.idempotencyKey])).toEqual([["a", "k1"], ["b", "k2"], ["c", "k3"]])
    expect(rows[0]).toEqual({ id: "a", tenantId: "t1", idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await computeOutboxFingerprint(batch[0]!) })
  })

  it("reads once for the rows the insert skipped and accepts a replay with the same fingerprint", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2"), rec("c", "k3")]
    const stored = [{ idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: await computeOutboxFingerprint(batch[1]!) }]
    const scripted = createScriptedDb("pg", (op) => (op.kind === "insert" ? [{ id: "a" }, { id: "c" }] : stored))
    await new DrizzleOutboxSink(scripted.db as never, dual, mapper).appendMany(batch)
    expect(inserts(scripted.ops)).toHaveLength(1)
    expect(selects(scripted.ops)).toHaveLength(1)
    const [select] = selects(scripted.ops)
    expect(select!.limit).toBe(1)
    expect(select!.where).toEqual({ sql: '("outbox_events"."idempotency_scope" IS NOT DISTINCT FROM $1 AND "outbox_events"."idempotency_key" = $2)', params: [scopeId, "k2"] })
  })

  it("matches skipped rows to stored rows by scope and key, and refuses a fingerprint that differs, a missing row, or a missing fingerprint", async () => {
    const batch = [rec("a", "k1"), rec("b", "k2", { other: 1 })]
    const wrong = (rows: unknown[]) => createScriptedDb("pg", (op) => (op.kind === "insert" ? [] : rows))
    const good = { idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await computeOutboxFingerprint(batch[0]!) }
    const bad = { idempotencyScope: scopeId, idempotencyKey: "k2", eventFingerprint: "someone-else" }
    await expect(new DrizzleOutboxSink(wrong([good, bad]).db as never, dual, mapper).appendMany(batch)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(new DrizzleOutboxSink(wrong([good]).db as never, dual, mapper).appendMany(batch)).rejects.toThrow()
    await expect(new DrizzleOutboxSink(wrong([good, { ...bad, eventFingerprint: undefined }]).db as never, dual, mapper).appendMany(batch)).rejects.toThrow()
    // Another scope's row with the same key is not this record's row.
    await expect(new DrizzleOutboxSink(wrong([good, { ...bad, idempotencyScope: "other" }]).db as never, dual, mapper).appendMany(batch)).rejects.toThrow()
  })

  it("checks a repeat inside the batch against the first, and counts a repeated id once", async () => {
    const first = rec("a", "k1")
    const clash = rec("b", "k1", { other: 1 })
    const stored = { idempotencyScope: scopeId, idempotencyKey: "k1", eventFingerprint: await computeOutboxFingerprint(first) }
    const onlyFirst = createScriptedDb("pg", (op) => (op.kind === "insert" ? [{ id: "a" }] : [stored]))
    await expect(new DrizzleOutboxSink(onlyFirst.db as never, dual, mapper).appendMany([first, clash])).rejects.toMatchObject({ code: "CONFLICT" })
    const same = createScriptedDb("pg", (op) => (op.kind === "insert" ? [{ id: "a" }] : [stored]))
    await new DrizzleOutboxSink(same.db as never, dual, mapper).appendMany([first, rec("a", "k1")])
    expect(selects(same.ops)).toHaveLength(1)
    const different = createScriptedDb("pg", (op) => (op.kind === "insert" ? [{ id: "a" }] : [stored]))
    await expect(new DrizzleOutboxSink(different.db as never, dual, mapper).appendMany([first, rec("a", "k1", { other: 2 })])).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("looks up by the tenant column when the table has no scope column", async () => {
    const batch = [rec("a", "k1")]
    const stored = [{ tenantId: "t1", idempotencyKey: "k1", eventFingerprint: await computeOutboxFingerprint(batch[0]!) }]
    const scripted = createScriptedDb("pg", (op) => (op.kind === "insert" ? [] : stored))
    await new DrizzleOutboxSink(scripted.db as never, tenantOnly, mapper).appendMany(batch)
    expect(selects(scripted.ops)[0]!.where).toEqual({ sql: '("outbox_events"."tenant_id" IS NOT DISTINCT FROM $1 AND "outbox_events"."idempotency_key" = $2)', params: ["t1", "k1"] })
  })

  it("validates every record before writing anything", async () => {
    const forged = { ...rec("b", "k2"), scopeId: "fscope:v1:forged" as never }
    const scripted = createScriptedDb("pg", () => [])
    await expect(new DrizzleOutboxSink(scripted.db as never, dual, mapper).appendMany([rec("a", "k1"), forged])).rejects.toThrow("scope identity does not match")
    expect(scripted.ops).toEqual([])
    const noKey = pgTable("outbox_events", { id: text("id"), tenantId: text("tenant_id") })
    await expect(new DrizzleOutboxSink(scripted.db as never, noKey, mapper).appendMany([rec("a", "k1")])).rejects.toThrow(ConfigurationError)
  })

  it("refuses a Drizzle build without onConflictDoNothing", async () => {
    const db = { insert: () => ({ values: () => ({}) }) }
    await expect(new DrizzleOutboxSink(db as never, dual, mapper).appendMany([rec("a", "k1")])).rejects.toThrow(new ConfigurationError("PostgreSQL outbox requires Drizzle onConflictDoNothing support"))
  })
})
