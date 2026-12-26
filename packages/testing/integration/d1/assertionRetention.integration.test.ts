import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConflictError } from "@xonava/core/domain"
import { updateCommand, deleteCommand, type AtomicBatchCommand } from "@xonava/core/persistence"
import { assertionRetentionPrune, createRetentionRunner } from "@xonava/core/execution"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider, createDrizzleD1AssertionRetention } from "@xonava/adapters/drizzle-d1"
import { xonavaIdempotencyAssertions, xonavaIdempotencyReceipts, xonavaOutboxEvents, xonavaAuditRecords, xonavaTagGenerations } from "@xonava/adapters/drizzle-d1/schema"
import { semanticContractDescriptor } from "../shared/semanticBatchEntities.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

// Rows the batches update; the guard table is the shipped idempotency_assertions (migration 0012 adds created_at_ms).
const rows = sqliteTable("assertion_retention_rows", { id: text("id").primaryKey(), status: text("status").notNull(), ownerId: text("owner_id").notNull(), version: integer("version").notNull() })
const HOUR = 3_600_000
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

let fixture: D1Fixture
let provider: { executeSemanticAtomicBatch(items: readonly AtomicBatchCommand[]): Promise<unknown>; executeAtomicBatch(plan: unknown): Promise<unknown> }
let retention: ReturnType<typeof createDrizzleD1AssertionRetention>
const all = async <T>(sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as T[]
const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
const guards = () => all<{ n: number; stamped: number }>("SELECT count(*) AS n, count(created_at_ms) AS stamped FROM idempotency_assertions")
const keysOf = async () => (await all<{ key: string }>("SELECT key FROM idempotency_assertions ORDER BY key")).map((row) => row.key)
const seed = async (...ids: string[]) => {
  await run("DELETE FROM assertion_retention_rows")
  for (const id of ids) await run("INSERT INTO assertion_retention_rows (id, status, owner_id, version) VALUES (?, 'open', 'o1', 1)", id)
}
const update = (id: string) => updateCommand({ entity: semanticContractDescriptor as never, id, values: { status: "done" } })

beforeAll(async () => {
  fixture = await openShippedD1Database(["idempotency"])
  await fixture.db.exec("CREATE TABLE assertion_retention_rows (id TEXT PRIMARY KEY, status TEXT NOT NULL, owner_id TEXT NOT NULL, version INTEGER NOT NULL)")
  const registry = new DrizzleEntityRegistry().register(semanticContractDescriptor, rows, { id: rows.id, status: rows.status, ownerId: rows.ownerId, version: rows.version })
  provider = createDrizzlePersistenceProvider({
    db: drizzle(fixture.db as never), registry, auditTable: xonavaAuditRecords, outboxTable: xonavaOutboxEvents, idempotencyTable: xonavaIdempotencyReceipts,
    idempotencyAssertionTable: xonavaIdempotencyAssertions, mutationAssertionTable: xonavaIdempotencyAssertions, tagGenerationTable: xonavaTagGenerations,
  } as never) as never
  retention = createDrizzleD1AssertionRetention(drizzle(fixture.db as never) as never, xonavaIdempotencyAssertions)
})
afterAll(async () => { await fixture?.close() })

describe("D1 guard row lifecycle on the shipped schema", () => {
  it("a committed conditional batch stores one stamped guard row, and a rolled-back one leaves the table empty", async () => {
    await seed("a", "b")
    await run("DELETE FROM idempotency_assertions")
    await expect(provider.executeSemanticAtomicBatch([update("missing")])).rejects.toBeInstanceOf(ConflictError)
    expect(await guards()).toEqual([{ n: 0, stamped: 0 }])
    await provider.executeSemanticAtomicBatch([update("a")])
    expect(await guards()).toEqual([{ n: 1, stamped: 1 }])
    expect(await all<{ status: string }>("SELECT status FROM assertion_retention_rows WHERE id = 'a'")).toEqual([{ status: "done" }])
  })

  it("the window keeps a recent guard and deletes an old or never-stamped one, at most limit per call", async () => {
    await run("DELETE FROM idempotency_assertions")
    // Guard-shaped rows (expected = actual, so the ownership fence does not apply): one written long ago, one written before 0012.
    await run(`INSERT INTO idempotency_assertions (scope, key, fingerprint, token, expected_affected_rows, actual_affected_rows, created_at_ms) VALUES ('__mutation__', 'old', '', '', 1, 1, ${NOW_MS} - ?)`, 3 * HOUR)
    await run("INSERT INTO idempotency_assertions (scope, key, fingerprint, token, expected_affected_rows, actual_affected_rows) VALUES ('__mutation__', 'legacy', '', '', 1, 1)")
    await seed("c")
    await provider.executeSemanticAtomicBatch([update("c")])
    expect(await retention.prune({ olderThanMs: HOUR, limit: 1 })).toEqual({ deleted: 1 })
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 1 })
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0 })
    expect(await keysOf()).toHaveLength(1)
    expect(await guards()).toEqual([{ n: 1, stamped: 1 }])
  })

  it("pruning every guard row leaves later batches with the same outcomes: stale writes still roll back, the fence still holds", async () => {
    await seed("d", "e")
    await run("DELETE FROM idempotency_assertions")
    await run("DELETE FROM idempotency_receipts")
    await run("INSERT INTO idempotency_receipts (id, scope, key, fingerprint, token, status, created_at) VALUES ('r1', 's', 'k', 'fp', 'live', 'in-progress', 1)")
    await provider.executeSemanticAtomicBatch([update("d")])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await retention.prune({ olderThanMs: 1 })).toEqual({ deleted: 1 })
    expect(await guards()).toEqual([{ n: 0, stamped: 0 }])

    await expect(provider.executeSemanticAtomicBatch([update("missing")])).rejects.toBeInstanceOf(ConflictError)
    await expect(provider.executeAtomicBatch({ items: [
      { kind: "idempotency", commit: { scope: "s", key: "k", fingerprint: "fp", token: "stale" } },
    ] })).rejects.toBeInstanceOf(ConflictError)
    expect(await all<{ status: string }>("SELECT status FROM idempotency_receipts WHERE id = 'r1'")).toEqual([{ status: "in-progress" }])
    await expect(provider.executeAtomicBatch({ items: [
      { kind: "idempotency", commit: { scope: "s", key: "k", fingerprint: "fp", token: "live" } },
    ] })).resolves.toBeDefined()
    expect(await all<{ status: string }>("SELECT status FROM idempotency_receipts WHERE id = 'r1'")).toEqual([{ status: "business-committed" }])
    await provider.executeSemanticAtomicBatch([update("e")])
    expect(await all<{ status: string }>("SELECT status FROM assertion_retention_rows WHERE id IN ('d', 'e') ORDER BY id")).toEqual([{ status: "done" }, { status: "done" }])
  })

  it("prunes that overlap running batches never change a batch's outcome", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `w${String(index).padStart(2, "0")}`)
    await seed(...ids)
    await run("DELETE FROM idempotency_assertions")
    const prune = assertionRetentionPrune(retention, { olderThanMs: 1, limit: 3 })
    const batches = ids.map((id) => provider.executeSemanticAtomicBatch([update(id)]))
    const pruned = Array.from({ length: 5 }, () => createRetentionRunner({ prunes: [prune] }).run())
    await Promise.all([...batches, ...pruned])
    expect(await all<{ n: number }>("SELECT count(*) AS n FROM assertion_retention_rows WHERE status = 'done'")).toEqual([{ n: 10 }])
  })

  it("delete commands are guarded too, and their guard rows are pruned like any other", async () => {
    await seed("x")
    await run("DELETE FROM idempotency_assertions")
    await provider.executeSemanticAtomicBatch([deleteCommand({ entity: semanticContractDescriptor as never, id: "x" })])
    expect(await guards()).toEqual([{ n: 1, stamped: 1 }])
    expect(await all("SELECT id FROM assertion_retention_rows WHERE id = 'x'")).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await createRetentionRunner({ prunes: [assertionRetentionPrune(retention, { olderThanMs: 1 })] }).run()).toMatchObject({ ok: true, complete: true, deleted: 1 })
  })
})
