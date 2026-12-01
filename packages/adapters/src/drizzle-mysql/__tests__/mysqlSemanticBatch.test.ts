import { describe, expect, it } from "vitest"
import { MySqlDialect, int, json, mysqlTable, varchar, datetime } from "drizzle-orm/mysql-core"
import type { SQL } from "drizzle-orm"
import { ConfigurationError, ConflictError, encodeExecutionScopeId } from "@xonava/core/domain"
import { auditCommand, cacheGenerationCommand, createTenantScopedPersistenceProvider, deleteCommand, idempotencyCommitCommand, insertCommand, outboxCommand, updateCommand, type AtomicBatchCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { fingerprintOutboxRecord } from "../../drizzle-shared/outbox"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlPersistenceProvider } from "../drizzlePersistenceProvider"
import { createScriptedDb, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const rows = mysqlTable("rows", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }), status: varchar("status", { length: 100 }), version: int("version").notNull() })
const audit = mysqlTable("audit", { id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at").notNull(), tenantId: varchar("tenant_id", { length: 100 }), action: varchar("action", { length: 100 }), resourceType: varchar("resource_type", { length: 100 }), resourceId: varchar("resource_id", { length: 100 }), actorId: varchar("actor_id", { length: 100 }), actorType: varchar("actor_type", { length: 100 }), oldValue: json("old_value"), newValue: json("new_value"), metadata: json("metadata") })
const outbox = mysqlTable("outbox", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }), idempotencyScope: varchar("idempotency_scope", { length: 100 }).notNull(), idempotencyKey: varchar("idempotency_key", { length: 100 }).notNull(), eventFingerprint: varchar("event_fingerprint", { length: 100 }).notNull(), eventType: varchar("event_type", { length: 100 }), payload: json("payload") })
const receipts = mysqlTable("receipts", { scope: varchar("scope", { length: 100 }), key: varchar("key", { length: 100 }), fingerprint: varchar("fingerprint", { length: 100 }), token: varchar("token", { length: 100 }), status: varchar("status", { length: 100 }), result: json("result"), resourceEntity: varchar("resource_entity", { length: 100 }), resourceId: varchar("resource_id", { length: 100 }), resourceVersion: varchar("resource_version", { length: 100 }), pendingInvalidations: json("pending_invalidations"), completedAt: datetime("completed_at") })

const descriptor = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, status: { type: "string" }, version: { type: "number" } } } as never
const columnMap = { id: rows.id, tenantId: rows.tenantId, status: rows.status, version: rows.version }
const ref = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "status", "version"] }
const actor = { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never
const scope = { kind: "platform", platformKey: "p" } as const
const dialect = new MySqlDialect()

type Answer = (op: ScriptedOp) => unknown
const ok: Answer = () => [{ affectedRows: 1 }, undefined]
function build(answer: Answer, extra: Record<string, unknown> = {}, constraintMap?: Record<string, string>) {
  const scripted = createScriptedDb("mysql", answer)
  const transactions: unknown[] = []
  const executed: string[] = []
  const executes: unknown[] = []
  const db = {
    ...scripted.db,
    execute: async (query: SQL) => { executed.push(dialect.sqlToQuery(query).sql); executes.push(query); return [[{ generation: 3 }], []] },
    transaction: async (callback: (tx: unknown) => Promise<unknown>, config: unknown) => { transactions.push(config); return callback(db) },
  }
  const registry = new DrizzleMySqlEntityRegistry().register(descriptor, rows, columnMap)
  const provider = createDrizzleMySqlPersistenceProvider({ db: db as never, registry, ...(constraintMap ? { constraintMap } : {}), ...extra }) as unknown as SemanticAtomicBatchProvider
  return { provider, ops: scripted.ops, transactions, executed }
}

describe("MySQL semantic atomic batch", () => {
  it("advertises the capability on the provider outside a transaction only", async () => {
    const { provider } = build(ok)
    expect(provider.capabilities.semanticAtomicBatch).toBe(true)
    await (provider as unknown as { runInTransaction(work: (scoped: SemanticAtomicBatchProvider) => Promise<void>): Promise<void> }).runInTransaction(async (scoped) => {
      expect(scoped.capabilities.semanticAtomicBatch).toBeUndefined()
      expect((scoped as { executeSemanticAtomicBatch?: unknown }).executeSemanticAtomicBatch).toBeUndefined()
    })
  })

  it("runs the commands as one transaction, in order, with the statements the repositories would issue", async () => {
    const { provider, ops, transactions } = build(ok)
    const results = await provider.executeSemanticAtomicBatch([
      insertCommand({ entity: ref, values: { id: "n", tenantId: "t", status: "new" } }),
      updateCommand({ entity: ref, id: "a", expectedVersion: 2, values: { status: "x" } }),
      deleteCommand({ entity: ref, id: "b", expectedVersion: 5 }),
    ])
    expect(transactions).toHaveLength(1)
    expect(ops.map((op) => op.kind)).toEqual(["insert", "update", "delete"])
    expect(ops[0]).toMatchObject({ table: rows, values: { id: "n", tenantId: "t", status: "new", version: 1 } })
    expect(ops[1]!.where).toEqual({ sql: "(`rows`.`id` = ? and `rows`.`version` = ? and `rows`.`version` < 9007199254740991)", params: ["a", 2] })
    expect(ops[1]!.set).toMatchObject({ status: "x" })
    expect(ops[2]!.where).toEqual({ sql: "(`rows`.`id` = ? and `rows`.`version` = ?)", params: ["b", 5] })
    expect(results).toEqual([{ kind: "insert", result: { affectedRows: 1 } }, { kind: "update", result: { affectedRows: 1 } }, { kind: "delete", result: { affectedRows: 1 } }])
  })

  it("fails the whole batch with ConflictError when an update or delete matched no row", async () => {
    for (const command of [updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "a" })]) {
      const { provider } = build((op) => [{ affectedRows: op.kind === "insert" ? 1 : 0 }, undefined])
      const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n" } }), command]).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ConflictError)
      expect((error as ConflictError).details).toMatchObject({ dialect: "mysql", reason: "semantic-batch-miss", command: command.kind, entity: "rows" })
    }
  })

  it("validates every command before it opens a transaction", async () => {
    const { provider, ops, transactions } = build(ok)
    await expect(provider.executeSemanticAtomicBatch([{ version: 1, kind: "update", entity: ref, id: "a", values: { nope: 1 } } as unknown as AtomicBatchCommand])).rejects.toThrow(/Invalid atomic-batch command/)
    expect(transactions).toEqual([])
    expect(ops).toEqual([])
  })

  it("refuses an unregistered entity, and an entity registered without its descriptor", async () => {
    const { provider } = build(ok)
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: { name: "ghost", fields: ["id"] }, values: { id: "a" } })])).rejects.toBeInstanceOf(ConfigurationError)
    const scripted = createScriptedDb("mysql", ok)
    const bare = createDrizzleMySqlPersistenceProvider({ db: { ...scripted.db, transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(scripted.db) } as never, registry: { get: () => ({ table: rows, columnMap }) } as never }) as unknown as SemanticAtomicBatchProvider
    await expect(bare.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a" } })])).rejects.toThrow(/registered without its descriptor/)
  })

  it("maps a duplicate key on a listed index to ConflictError carrying the field only", async () => {
    const sqlMessage = "Duplicate entry 'x' for key 'rows.status_unique'"
    const duplicate = Object.assign(new Error(sqlMessage), { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage })
    const { provider } = build(() => { throw duplicate }, {}, { status_unique: "status" })
    const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a" } })]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).details).toMatchObject({ field: "status" })
    expect(JSON.stringify(error)).not.toContain("status_unique")
  })

  describe("the other command kinds", () => {
    const record = auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId: null, actor, oldValue: null, newValue: null })
    const event = outboxCommand({
      id: "o1", type: "t", version: 1, scope, scopeId: encodeExecutionScopeId(scope), tenantId: null, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: { n: 1 }, occurredAt: new Date(0), kind: "internal",
    } as never)
    const receipt = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t" })
    const store = { joinTransaction: (persistence: unknown) => ({ getTagGeneration: async () => "0", advanceTagGeneration: async (tag: string) => { joined.push({ persistence, tag }); return "1" } }) }
    const joined: { persistence: unknown; tag: string }[] = []
    const tables = { auditTable: audit, outboxTable: outbox, mapOutboxRecord: (item: { type: string; payload: unknown }) => ({ eventType: item.type, payload: item.payload }), idempotencyTable: receipts, tagGenerationStore: store }

    it("writes an audit row on the batch's transaction", async () => {
      const { provider, ops } = build(ok, tables)
      await provider.executeSemanticAtomicBatch([record])
      expect(ops[0]).toMatchObject({ kind: "insert", table: audit, values: { id: "a1", action: "x", resourceType: "rows" } })
    })

    it("writes an outbox row with the framework-owned identity", async () => {
      const stored = await fingerprintOutboxRecord((event as unknown as { record: never }).record)
      const { provider, ops } = build((op) => (op.kind === "select" ? [{ eventFingerprint: stored }] : [{ affectedRows: 1 }, undefined]), tables)
      await provider.executeSemanticAtomicBatch([event])
      expect(ops[0]).toMatchObject({ kind: "insert", table: outbox, values: { id: "o1", idempotencyKey: "k", eventType: "t", idempotencyScope: encodeExecutionScopeId(scope) } })
    })

    it("marks the idempotency receipt committed, and a lost reservation is a ConflictError", async () => {
      const { provider, ops } = build(ok, tables)
      await provider.executeSemanticAtomicBatch([receipt])
      expect(ops[0]).toMatchObject({ kind: "update", table: receipts, set: { status: "business-committed" } })
      expect(ops[0]!.where!.params).toEqual(["s", "k", "f", "t"])
      const lost = build(() => [{ affectedRows: 0 }, undefined], tables)
      await expect(lost.provider.executeSemanticAtomicBatch([receipt])).rejects.toBeInstanceOf(ConflictError)
    })

    it("advances the cache generation through the store joined to the batch's own transaction", async () => {
      const { provider } = build(ok, tables)
      const results = await provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])
      expect(joined).toHaveLength(1)
      expect(joined[0]!.tag).toBe("tag")
      expect(joined[0]!.persistence).toBeDefined()
      expect(results).toEqual([{ kind: "cacheGeneration", result: { applied: true } }])
    })

    it("names the missing table or store for each kind", async () => {
      const { provider } = build(ok)
      await expect(provider.executeSemanticAtomicBatch([record])).rejects.toThrow(new ConfigurationError("MySQL semantic atomic batches require auditTable for audit commands."))
      await expect(provider.executeSemanticAtomicBatch([event])).rejects.toThrow("require outboxTable and mapOutboxRecord for outbox commands")
      await expect(provider.executeSemanticAtomicBatch([receipt])).rejects.toThrow("require idempotencyTable for idempotencyCommit commands")
      await expect(provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])).rejects.toThrow("require tagGenerationStore for cacheGeneration commands")
      await expect(build(ok, { outboxTable: outbox }).provider.executeSemanticAtomicBatch([event])).rejects.toThrow("outboxTable and mapOutboxRecord")
      await expect(build(ok, { mapOutboxRecord: tables.mapOutboxRecord }).provider.executeSemanticAtomicBatch([event])).rejects.toThrow("outboxTable and mapOutboxRecord")
    })
  })

  it("passes through the tenant-scoped wrapper: the tenant predicate reaches the statement", async () => {
    const { provider, ops } = build(ok)
    const scoped = createTenantScopedPersistenceProvider(provider, "tenant-a") as unknown as SemanticAtomicBatchProvider
    await scoped.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n" } }), deleteCommand({ entity: ref, id: "a" })])
    expect(ops[0]!.values).toMatchObject({ id: "n", tenantId: "tenant-a" })
    expect(ops[1]!.where!.params).toContain("tenant-a")
  })
})
