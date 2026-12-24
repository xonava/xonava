import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import { auditCommand, checkCommand, deleteCommand, insertCommand, updateCommand, type AtomicBatchCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { xonavaAuditRecords, xonavaIdempotencyAssertions, xonavaIdempotencyReceipts, xonavaOutboxEvents, xonavaTagGenerations } from "@xonava/adapters/drizzle-d1/schema"
import { SEMANTIC_BATCH_CONTRACT_ENTITY, SEMANTIC_BATCH_TYPED_ENTITY, runSemanticAtomicBatchContractTests, runSemanticAtomicBatchTypedTests } from "../../src/index.js"
import { commitOnlyEffect, retrySafeEffect, runOperation, type MutationOperationContext } from "@xonava/core/operation"
import { allowUnrestricted } from "../shared/allowUnrestricted.js"
import { environmentFor, type WholeOperationRetryHarness } from "../shared/wholeOperationRetry.js"
import { mapNestedOutboxRecord } from "../shared/nestedDurableEffects.js"
import { readThroughRepository, semanticContractDescriptor, semanticTypedDescriptor } from "../shared/semanticBatchEntities.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const contractRows = sqliteTable("semantic_batch_contract_rows", { id: text("id").primaryKey(), status: text("status"), ownerId: text("owner_id").notNull(), version: integer("version").notNull() })
// SQLite has no 64-bit integer or byte binding through D1's JSON transport, so the typed table omits `big` and `blob` values (see supports below).
const typedRows = sqliteTable("semantic_batch_typed_rows", {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), label: text("label").notNull(), bornAt: integer("born_at", { mode: "timestamp_ms" }), big: integer("big", { mode: "number" }),
  doc: text("doc", { mode: "json" }), note: text("note"), blob: text("blob"), version: integer("version").notNull(),
})

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider> & SemanticAtomicBatchProvider
let bare: ReturnType<typeof createDrizzlePersistenceProvider> & SemanticAtomicBatchProvider
const all = async <T>(sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as T[]
const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE semantic_batch_contract_rows (id TEXT PRIMARY KEY, status TEXT, owner_id TEXT NOT NULL, version INTEGER NOT NULL)")
  await fixture.db.exec("CREATE TABLE semantic_batch_typed_rows (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, label TEXT NOT NULL, born_at INTEGER, big INTEGER, doc TEXT, note TEXT, blob TEXT, version INTEGER NOT NULL)")
  const db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry()
    .register(semanticContractDescriptor, contractRows, { id: contractRows.id, status: contractRows.status, ownerId: contractRows.ownerId, version: contractRows.version })
    .register(semanticTypedDescriptor, typedRows, { id: typedRows.id, tenantId: typedRows.tenantId, label: typedRows.label, bornAt: typedRows.bornAt, big: typedRows.big, doc: typedRows.doc, note: typedRows.note, blob: typedRows.blob, version: typedRows.version })
  provider = createDrizzlePersistenceProvider({
    db, registry, auditTable: xonavaAuditRecords, outboxTable: xonavaOutboxEvents, idempotencyTable: xonavaIdempotencyReceipts, idempotencyAssertionTable: xonavaIdempotencyAssertions,
    mutationAssertionTable: xonavaIdempotencyAssertions, tagGenerationTable: xonavaTagGenerations, mapOutboxRecord: mapNestedOutboxRecord,
  } as never) as never
  // No guard table: an update or delete cannot roll the batch back, so it must not run at all.
  bare = createDrizzlePersistenceProvider({ db, registry }) as never
})
afterAll(async () => { await fixture?.close() })

runSemanticAtomicBatchContractTests("D1", {
  createHarness: () => ({
    provider,
    async seed(rows) {
      await run("DELETE FROM semantic_batch_contract_rows")
      await run("DELETE FROM audit_records")
      for (const row of rows) await run("INSERT INTO semantic_batch_contract_rows (id, status, owner_id, version) VALUES (?, ?, ?, ?)", row.id, row.status, row.ownerId, row.version)
    },
    async readRows() { return (await all<{ id: string; status: string; owner_id: string; version: number }>("SELECT * FROM semantic_batch_contract_rows ORDER BY id")).map((row) => ({ id: row.id, status: row.status, ownerId: row.owner_id, version: Number(row.version) })) },
    async readAuditIds() { return (await all<{ id: string }>("SELECT id FROM audit_records")).map((row) => row.id) },
  }),
})

runSemanticAtomicBatchTypedTests("D1", {
  supports: { bigint: false, bytes: false },
  createHarness: () => ({
    provider,
    async seed(rows) {
      await run("DELETE FROM semantic_batch_typed_rows")
      await run("DELETE FROM audit_records")
      const repository = provider.repository(semanticTypedDescriptor)
      for (const row of rows) await repository.insert(row)
    },
    readRows: () => readThroughRepository(provider.repository(semanticTypedDescriptor) as never),
    async readAuditIds() { return (await all<{ id: string }>("SELECT id FROM audit_records")).map((row) => row.id) },
  }),
})

describe("D1 semantic atomic batch: the atomic-miss technique", () => {
  const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
  const seed = async () => {
    await run("DELETE FROM semantic_batch_contract_rows")
    await run("DELETE FROM audit_records")
    await run("INSERT INTO semantic_batch_contract_rows (id, status, owner_id, version) VALUES ('a', 'open', 'u1', 1)")
  }

  it("declares the capability next to the opaque one", () => {
    expect(provider.capabilities).toMatchObject({ atomicBatch: true, semanticAtomicBatch: true })
  })

  const guardRows = async () => (await all<{ n: number }>("SELECT count(*) AS n FROM idempotency_assertions"))[0]!.n

  it("fails a conditional miss through the mutation-assertion guard, not through the framework: the driver sees one batch that D1 rolled back", async () => {
    await seed()
    const guardsBefore = await guardRows()
    const error = await provider.executeSemanticAtomicBatch([
      insertCommand({ entity, values: { id: "n", status: "new", ownerId: "u1", version: 1 } }),
      updateCommand({ entity, id: "a", expectedVersion: 9, values: { status: "stale" } }),
    ]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).details).toMatchObject({ dialect: "d1", reason: "mutation-assertion" })
    expect(await all("SELECT id FROM semantic_batch_contract_rows ORDER BY id")).toEqual([{ id: "a" }])
    // The failing guard insert rolled back with the batch, so a refused batch leaves no guard row behind.
    expect(await guardRows()).toBe(guardsBefore)
  })

  it("never starts an update, delete or check on a provider without the guard table", async () => {
    await seed()
    for (const command of [updateCommand({ entity, id: "a", values: { status: "x" } }), deleteCommand({ entity, id: "a" }), checkCommand({ entity, id: "a" })]) {
      await expect(bare.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "n", status: "new", ownerId: "u1", version: 1 } }), command])).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(await all("SELECT id FROM semantic_batch_contract_rows ORDER BY id")).toEqual([{ id: "a" }])
    // An insert needs no guard.
    await expect(bare.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "n", status: "new", ownerId: "u1", version: 1 } })])).resolves.toHaveLength(1)
  })

  it("leaves exactly one guard row per committed update or delete (the documented cost of the technique) and none for an insert", async () => {
    await seed()
    const before = await guardRows()
    await provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "n", status: "new", ownerId: "u1", version: 1 } }), updateCommand({ entity, id: "a", values: { status: "x" } }), deleteCommand({ entity, id: "n" })])
    expect(await guardRows()).toBe(before + 2)
    expect(await all("SELECT expected_affected_rows AS e, actual_affected_rows AS a FROM idempotency_assertions WHERE scope = '__mutation__' LIMIT 1")).toEqual([{ e: 1, a: 1 }])
  })

  it("keeps the unit atomic when the engine refuses a later item for another reason", async () => {
    await seed()
    const duplicate: AtomicBatchCommand[] = [updateCommand({ entity, id: "a", values: { status: "x" } }), insertCommand({ entity, values: { id: "a", status: "dup", ownerId: "u1", version: 1 } })]
    await expect(provider.executeSemanticAtomicBatch(duplicate)).rejects.toBeInstanceOf(ConflictError)
    expect(await all("SELECT status FROM semantic_batch_contract_rows")).toEqual([{ status: "open" }])
  })

  it("rolls an audit row back with the batch and reports positional results", async () => {
    await seed()
    const record = (id: string) => (auditCommand({ id, occurredAt: new Date(0), action: "x", resourceType: "row", resourceId: "a", tenantId: null, actor: { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } }, oldValue: null, newValue: null }))
    const results = await provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "x" } }), record("audit-ok")])
    expect(results).toEqual([{ kind: "update", result: { affectedRows: 1 } }, { kind: "audit", result: { applied: true } }])
    await expect(provider.executeSemanticAtomicBatch([record("audit-lost"), deleteCommand({ entity, id: "missing" })])).rejects.toBeInstanceOf(ConflictError)
    expect((await all<{ id: string }>("SELECT id FROM audit_records")).map((row) => row.id)).toEqual(["audit-ok"])
  })

  it("is refused for a ref that disagrees with the registered entity", async () => {
    await seed()
    const wrong = insertCommand({ entity: { ...entity, versionField: undefined, fields: [...entity.fields] } as never, values: { id: "n", status: "new", ownerId: "u1" } })
    await expect(provider.executeSemanticAtomicBatch([wrong])).rejects.toBeInstanceOf(ConfigurationError)
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: { name: "unregistered", fields: ["id"] }, values: { id: "x" } })])).rejects.toBeInstanceOf(ConfigurationError)
    expect(SEMANTIC_BATCH_TYPED_ENTITY.tenantField).toBe("tenantId")
  })
})

describe("D1 semantic atomic batch: limits", () => {
  it("counts the guard statements: a batch that fits as commands but not as statements is refused before it runs", async () => {
    const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
    await run("DELETE FROM semantic_batch_contract_rows")
    for (let index = 0; index < 60; index++) await run("INSERT INTO semantic_batch_contract_rows (id, status, owner_id, version) VALUES (?, 'open', 'u1', 1)", `r${index}`)
    const updates = Array.from({ length: 60 }, (_, index) => updateCommand({ entity, id: `r${index}`, values: { status: "x" } }))
    await expect(provider.executeSemanticAtomicBatch(updates)).rejects.toMatchObject({ code: "D1_BATCH_LIMIT_EXCEEDED", details: { limit: "maxBatchItems", actual: 120, maximum: 100 } })
    expect(await all("SELECT id FROM semantic_batch_contract_rows WHERE status = 'x'")).toEqual([])
  })
})

describe("D1 effect typing on a semantic atomic batch", () => {
  const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
  const harness = (): WholeOperationRetryHarness => ({ persistence: provider, outboxSinkFactory: { create: () => { throw new Error("unused: the batch carries the outbox records") } }, entity: entity as never, rows: async () => ({}), outboxCount: async () => 0 })
  const definition = (key: string, commands: () => AtomicBatchCommand[], observed: string[]): Parameters<typeof runOperation>[0]["definition"] => ({
    key, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id", "status", "ownerId", "version"), atomicity: { kind: "atomic-batch" }, commands: "semantic",
    prepare: async ({ operation }: { operation: { addEffect: MutationOperationContext["addEffect"] } }) => {
      await operation.addEffect(retrySafeEffect({ name: "warm", run: async () => { observed.push("retry-safe") } }))
      await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { observed.push(`commit-only:${(await all<{ n: number }>("SELECT count(*) AS n FROM semantic_batch_contract_rows WHERE id = 'fx'"))[0]!.n}`) } }))
      return { commands: commands(), result: { ok: true } }
    },
  } as never)
  const seed = async () => { await run("DELETE FROM semantic_batch_contract_rows"); await run("DELETE FROM audit_records"); await run("INSERT INTO semantic_batch_contract_rows (id, status, owner_id, version) VALUES ('a', 'open', 'u1', 1)") }

  it("runs the commit-only effect once, after the batch commits and sees the committed row; the retry-safe effect runs while preparing", async () => {
    await seed()
    const observed: string[] = []
    await runOperation({ operation: environmentFor(harness(), "d1-fx-ok", { strictEffectTyping: true, deferredExecution: true }), definition: definition("d1-fx-ok", () => [insertCommand({ entity, values: { id: "fx", status: "new", ownerId: "u1", version: 1 } })], observed), input: {} })
    expect(observed).toEqual(["retry-safe", "commit-only:1"])
  })

  it("never runs the commit-only effect when the batch rolls back", async () => {
    await seed()
    const observed: string[] = []
    await expect(runOperation({
      operation: environmentFor(harness(), "d1-fx-fail", { strictEffectTyping: true, deferredExecution: true }),
      definition: definition("d1-fx-fail", () => [insertCommand({ entity, values: { id: "fx", status: "new", ownerId: "u1", version: 1 } }), updateCommand({ entity, id: "a", expectedVersion: 9, values: { status: "stale" } })], observed),
      input: {},
    })).rejects.toBeInstanceOf(ConflictError)
    expect(observed).toEqual(["retry-safe"])
    expect(await all("SELECT id FROM semantic_batch_contract_rows WHERE id = 'fx'")).toEqual([])
  })
})
