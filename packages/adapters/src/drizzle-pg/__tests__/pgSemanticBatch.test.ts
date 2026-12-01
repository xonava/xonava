import { describe, expect, it } from "vitest"
import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { ConfigurationError, ConflictError, TenantScopeViolationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { auditCommand, cacheGenerationCommand, createTenantScopedPersistenceProvider, deleteCommand, idempotencyCommitCommand, insertCommand, outboxCommand, updateCommand, type AtomicBatchCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "../drizzlePersistenceProvider"
import { createScriptedDb, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const rows = pgTable("rows", { id: text("id").primaryKey(), tenantId: text("tenant_id"), status: text("status"), version: integer("version").notNull() })
const audit = pgTable("audit", { id: text("id").primaryKey(), createdAt: timestamp("created_at").notNull(), tenantId: text("tenant_id"), action: text("action").notNull(), resourceType: text("resource_type"), resourceId: text("resource_id"), actorId: text("actor_id"), actorType: text("actor_type"), impersonatedByAdminId: text("i"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata") })
const outbox = pgTable("outbox", { id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(), eventFingerprint: text("event_fingerprint").notNull(), eventType: text("event_type"), payload: jsonb("payload") })
const receipts = pgTable("receipts", { scope: text("scope"), key: text("key"), fingerprint: text("fingerprint"), token: text("token"), status: text("status"), result: text("result"), resourceEntity: text("resource_entity"), resourceId: text("resource_id"), resourceVersion: text("resource_version"), pendingInvalidations: text("pending_invalidations"), completedAt: timestamp("completed_at") })
const generations = pgTable("tag_generations", { tag: text("tag").primaryKey(), generation: integer("generation").notNull() })
const noTag = pgTable("no_tag", { name: text("name") })

const descriptor = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, status: { type: "string" }, version: { type: "number" } } } as never
const columnMap = { id: rows.id, tenantId: rows.tenantId, status: rows.status, version: rows.version }
const ref = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "status", "version"] }
const actor = { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never
const scope = { kind: "platform", platformKey: "p" } as const

type Answer = (op: ScriptedOp) => unknown
function build(answer: Answer, extra: Record<string, unknown> = {}, constraintMap?: Record<string, string>) {
  const scripted = createScriptedDb("pg", answer)
  const transactions: unknown[] = []
  const db = { ...scripted.db, transaction: async (callback: (tx: unknown) => Promise<unknown>, config: unknown) => { transactions.push(config); return callback(scripted.db) } }
  const registry = new DrizzleEntityRegistry().register(descriptor, rows, columnMap)
  const provider = createDrizzlePersistenceProvider({ db: db as never, registry, ...(constraintMap ? { constraintMap } : {}), ...extra }) as unknown as SemanticAtomicBatchProvider & { runInTransaction: unknown }
  return { provider, ops: scripted.ops, transactions }
}
const ok: Answer = () => ({ rowCount: 1 })

describe("PostgreSQL semantic atomic batch", () => {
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
    expect(ops[1]!.where).toEqual({ sql: '("rows"."id" = $1 and "rows"."version" = $2 and "rows"."version" < 9007199254740991)', params: ["a", 2] })
    expect(ops[1]!.set).toMatchObject({ status: "x" })
    expect(ops[2]!.where).toEqual({ sql: '("rows"."id" = $1 and "rows"."version" = $2)', params: ["b", 5] })
    expect(results).toEqual([{ kind: "insert", result: { affectedRows: 1 } }, { kind: "update", result: { affectedRows: 1 } }, { kind: "delete", result: { affectedRows: 1 } }])
  })

  it("fails the whole batch with ConflictError when an update or delete matched no row", async () => {
    for (const command of [updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "a" })]) {
      const { provider } = build((op) => ({ rowCount: op.kind === "insert" ? 1 : 0 }))
      const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n" } }), command]).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ConflictError)
      expect((error as ConflictError).details).toMatchObject({ dialect: "postgresql", reason: "semantic-batch-miss", command: command.kind, entity: "rows" })
    }
  })

  it("validates every command before it opens a transaction", async () => {
    const { provider, ops, transactions } = build(ok)
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n" } }), { version: 1, kind: "update", entity: ref, id: "a", values: { nope: 1 } } as unknown as AtomicBatchCommand])).rejects.toThrow(/Invalid atomic-batch command/)
    expect(transactions).toEqual([])
    expect(ops).toEqual([])
  })

  it("refuses an entity that is not registered, or whose reference disagrees, as a ConfigurationError", async () => {
    const { provider } = build(ok)
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: { name: "ghost", fields: ["id"] }, values: { id: "a" } })])).rejects.toBeInstanceOf(ConfigurationError)
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: { ...ref, tenantField: undefined } as never, values: { id: "a" } })])).rejects.toThrow(/tenant field/)
  })

  it("refuses an entity registered without its descriptor", async () => {
    const scripted = createScriptedDb("pg", ok)
    const registry = { get: () => ({ table: rows, columnMap }) }
    const provider = createDrizzlePersistenceProvider({ db: { ...scripted.db, transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(scripted.db) } as never, registry: registry as never }) as unknown as SemanticAtomicBatchProvider
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a" } })])).rejects.toThrow(/registered without its descriptor/)
  })

  it("maps a unique violation on a listed constraint to ConflictError carrying the field", async () => {
    const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint: "rows_status_unique" })
    const { provider } = build(() => { throw violation }, {}, { rows_status_unique: "status" })
    const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a" } })]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).details).toMatchObject({ field: "status" })
    expect(JSON.stringify(error)).not.toContain("rows_status_unique")
  })

  it("normalizes an unknown write failure without leaking the provider's text", async () => {
    const { provider } = build(() => { throw Object.assign(new Error("secret sql text"), { code: "XX000" }) })
    const error = await provider.executeSemanticAtomicBatch([updateCommand({ entity: ref, id: "a", values: { status: "x" } })]).catch((caught: unknown) => caught as Error)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain("secret")
  })

  describe("the other command kinds", () => {
    const record = auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId: null, actor, oldValue: null, newValue: null })
    const event = outboxCommand({
      id: "o1", type: "t", version: 1, scope, scopeId: encodeExecutionScopeId(scope), tenantId: null, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: { n: 1 }, occurredAt: new Date(0), kind: "internal",
    } as never)
    const receipt = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: ["tag"] })
    const tables = { auditTable: audit, outboxTable: outbox, mapOutboxRecord: (item: { type: string; payload: unknown }) => ({ eventType: item.type, payload: item.payload }), idempotencyTable: receipts, tagGenerationTable: generations }

    it("writes an audit row on the batch's transaction", async () => {
      const { provider, ops } = build(ok, tables)
      await provider.executeSemanticAtomicBatch([record])
      expect(ops).toHaveLength(1)
      expect(ops[0]).toMatchObject({ kind: "insert", table: audit, values: { id: "a1", action: "x", resourceType: "rows" } })
    })

    it("writes an outbox row with the framework-owned identity", async () => {
      const { provider, ops } = build(ok, tables)
      await provider.executeSemanticAtomicBatch([event])
      expect(ops[0]).toMatchObject({ kind: "insert", table: outbox, conflictDoNothing: true, values: { id: "o1", idempotencyKey: "k", eventType: "t", idempotencyScope: encodeExecutionScopeId(scope) } })
    })

    it("marks the idempotency receipt committed, and a lost reservation is a ConflictError", async () => {
      const { provider, ops } = build(ok, tables)
      await provider.executeSemanticAtomicBatch([receipt])
      expect(ops[0]).toMatchObject({ kind: "update", table: receipts, set: { status: "business-committed" } })
      expect(ops[0]!.where!.params).toEqual(["s", "k", "f", "t"])
      const lost = build(() => ({ rowCount: 0 }), tables)
      await expect(lost.provider.executeSemanticAtomicBatch([receipt])).rejects.toBeInstanceOf(ConflictError)
    })

    it("advances the cache generation with one upsert on the transaction's session", async () => {
      const upserts: { table: unknown; values: unknown; config: unknown }[] = []
      const tx = { insert: (table: unknown) => ({ values: (values: unknown) => ({ onConflictDoUpdate: (config: unknown) => ({ returning: async () => { upserts.push({ table, values, config }); return [{ generation: 1 }] } }) }) }) }
      const registry = new DrizzleEntityRegistry().register(descriptor, rows, columnMap)
      const provider = createDrizzlePersistenceProvider({ db: { transaction: async (callback: (handle: unknown) => Promise<unknown>) => callback(tx) } as never, registry, tagGenerationTable: generations }) as unknown as SemanticAtomicBatchProvider
      const results = await provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])
      expect(upserts).toHaveLength(1)
      expect(upserts[0]).toMatchObject({ table: generations, values: { tag: "tag", generation: 1 } })
      expect(results).toEqual([{ kind: "cacheGeneration", result: { applied: true } }])
    })

    it("names the missing table or store for each kind", async () => {
      const { provider } = build(ok)
      await expect(provider.executeSemanticAtomicBatch([record])).rejects.toThrow(new ConfigurationError("PostgreSQL semantic atomic batches require auditTable for audit commands."))
      await expect(provider.executeSemanticAtomicBatch([event])).rejects.toThrow("require outboxTable and mapOutboxRecord for outbox commands")
      await expect(provider.executeSemanticAtomicBatch([receipt])).rejects.toThrow("require idempotencyTable for idempotencyCommit commands")
      await expect(provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])).rejects.toThrow("require tagGenerationTable for cacheGeneration commands")
      const onlyOutbox = build(ok, { outboxTable: outbox })
      await expect(onlyOutbox.provider.executeSemanticAtomicBatch([event])).rejects.toThrow("outboxTable and mapOutboxRecord")
      const onlyMapper = build(ok, { mapOutboxRecord: tables.mapOutboxRecord })
      await expect(onlyMapper.provider.executeSemanticAtomicBatch([event])).rejects.toThrow("outboxTable and mapOutboxRecord")
    })

    it("refuses a tag table without the tag and generation columns", async () => {
      const { provider } = build(ok, { tagGenerationTable: noTag })
      await expect(provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])).rejects.toThrow(new ConfigurationError("tagGenerationTable must expose tag and generation columns"))
      const half = pgTable("half", { tag: text("tag") })
      await expect(build(ok, { tagGenerationTable: half }).provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])).rejects.toThrow("tag and generation columns")
      const other = pgTable("other", { generation: integer("generation") })
      await expect(build(ok, { tagGenerationTable: other }).provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag")])).rejects.toThrow("tag and generation columns")
    })
  })

  it("passes through the tenant-scoped wrapper: the tenant predicate reaches the statement", async () => {
    const { provider, ops } = build(ok)
    const scoped = createTenantScopedPersistenceProvider(provider, "tenant-a") as unknown as SemanticAtomicBatchProvider
    await scoped.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n" } }), updateCommand({ entity: ref, id: "a", values: { status: "x" } })])
    expect(ops[0]!.values).toMatchObject({ id: "n", tenantId: "tenant-a" })
    expect(ops[1]!.where!.params).toContain("tenant-a")
    await expect(scoped.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n", tenantId: "other" } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
    expect(ops).toHaveLength(2)
  })
})
