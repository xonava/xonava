import { describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { ConfigurationError, ConflictError, Predicate, TenantScopeViolationError, ValidationError } from "@xonava/core/domain"
import {
  auditCommand, cacheGenerationCommand, createTenantScopedPersistenceProvider, deleteCommand, idempotencyCommitCommand, insertCommand, outboxCommand, updateCommand,
  type AtomicBatchCommand, type SemanticAtomicBatchProvider,
} from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { createFakeD1 } from "../../__tests__/support/fakeD1"
import { assertions, audit, auditRecord, FENCE, idempotency, items, outbox, outboxRecord, SCHEMA, tagGenerations, tenantEntity } from "./sqliteFixture"

const itemColumns = { id: items.id, tenantId: items.tenantId, name: items.name, version: items.version }
const ref = { name: "DxItem", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "name", "version"] }

function build(args: Record<string, unknown> = {}) {
  const d1 = createFakeD1([...SCHEMA])
  d1.sqlite.exec(FENCE)
  const registry = new DrizzleEntityRegistry().register(tenantEntity, items, itemColumns)
  const provider = createDrizzlePersistenceProvider({
    db: drizzle(d1 as never) as never, registry, auditTable: audit, outboxTable: outbox, idempotencyTable: idempotency, idempotencyAssertionTable: assertions,
    mutationAssertionTable: assertions, tagGenerationTable: tagGenerations, mapOutboxRecord: (record: { type: string; payload: unknown }) => ({ type: record.type, payload: JSON.stringify(record.payload) }),
    ...args,
  } as never) as unknown as SemanticAtomicBatchProvider
  const all = (query: string) => d1.sqlite.prepare(query).all() as Record<string, unknown>[]
  const count = (table: string) => (all(`SELECT count(*) AS c FROM ${table}`)[0] as { c: number }).c
  const seed = (id: string, tenantId = "t1", name = id, version = 1) => d1.sqlite.exec(`INSERT INTO dx_items (id, tenant_id, name, version) VALUES ('${id}', '${tenantId}', '${name}', ${version})`)
  return { d1, provider, all, count, seed }
}

describe("d1 semantic atomic batch", () => {
  it("is offered with the adapter, next to the opaque batch, and only then", () => {
    const { provider } = build()
    expect(provider.capabilities).toMatchObject({ atomicBatch: true, semanticAtomicBatch: true, interactiveTransactions: false })
    expect(provider.executeSemanticAtomicBatch).toBeTypeOf("function")
    const noBatch = createDrizzlePersistenceProvider({ db: { select: () => undefined } as never, registry: new DrizzleEntityRegistry().register(tenantEntity, items, itemColumns) }) as unknown as SemanticAtomicBatchProvider
    expect(noBatch.capabilities.atomicBatch).toBe(false)
    expect(noBatch.capabilities.semanticAtomicBatch).toBeUndefined()
    expect((noBatch as { executeSemanticAtomicBatch?: unknown }).executeSemanticAtomicBatch).toBeUndefined()
  })

  it("applies insert, update and delete in one batch with the framework's version handling", async () => {
    const { provider, all, seed } = build()
    seed("a")
    seed("b")
    const results = await provider.executeSemanticAtomicBatch([
      insertCommand({ entity: ref, values: { id: "n", tenantId: "t1", name: "new" } }),
      updateCommand({ entity: ref, id: "a", expectedVersion: 1, values: { name: "renamed" } }),
      deleteCommand({ entity: ref, id: "b", expectedVersion: 1 }),
    ])
    expect(results).toEqual([{ kind: "insert", result: { affectedRows: 1 } }, { kind: "update", result: { affectedRows: 1 } }, { kind: "delete", result: { affectedRows: 1 } }])
    expect(all("SELECT id, name, version FROM dx_items ORDER BY id")).toEqual([{ id: "a", name: "renamed", version: 2 }, { id: "n", name: "new", version: 1 }])
  })

  it("rolls the whole batch back, audit and cache generation included, when a conditional write matches no row", async () => {
    const { provider, all, count, seed } = build()
    seed("a")
    const error = await provider.executeSemanticAtomicBatch([
      insertCommand({ entity: ref, values: { id: "n", tenantId: "t1", name: "new" } }),
      auditCommand(auditRecord("audit-1")), cacheGenerationCommand("tag"),
      updateCommand({ entity: ref, id: "a", expectedVersion: 9, values: { name: "stale" } }),
    ]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).details).toMatchObject({ dialect: "d1", reason: "mutation-assertion" })
    expect(all("SELECT id FROM dx_items")).toEqual([{ id: "a" }])
    expect([count("dx_audit"), count("dx_tag_generations"), count("dx_assertions")]).toEqual([0, 0, 0])
  })

  it("misses on a condition, a version, or a missing row alike", async () => {
    const { provider, seed, all } = build()
    seed("a")
    for (const command of [
      updateCommand({ entity: ref, id: "a", condition: Predicate.eq("name", "other"), values: { name: "x" } }),
      deleteCommand({ entity: ref, id: "a", expectedVersion: 5 }),
      deleteCommand({ entity: ref, id: "missing" }),
    ]) await expect(provider.executeSemanticAtomicBatch([command])).rejects.toBeInstanceOf(ConflictError)
    expect(all("SELECT name, version FROM dx_items")).toEqual([{ name: "a", version: 1 }])
  })

  it("refuses an update or delete when no mutation-assertion table is configured, before anything is executed", async () => {
    const { provider, all, seed } = build({ mutationAssertionTable: undefined })
    seed("a")
    for (const command of [updateCommand({ entity: ref, id: "a", values: { name: "x" } }), deleteCommand({ entity: ref, id: "a" })]) {
      await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n", tenantId: "t1", name: "new" } }), command])).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(all("SELECT id FROM dx_items")).toEqual([{ id: "a" }])
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n", tenantId: "t1", name: "new" } })])).resolves.toHaveLength(1)
  })

  it("commits audit, outbox, cache generation and the idempotency receipt with the writes", async () => {
    const { provider, d1, all, count, seed } = build()
    seed("a")
    d1.sqlite.exec("INSERT INTO dx_idempotency (id, scope, key, fingerprint, token, status) VALUES ('i1', 's', 'k', 'fp', 'tok', 'in-progress')")
    const results = await provider.executeSemanticAtomicBatch([
      updateCommand({ entity: ref, id: "a", values: { name: "x" } }),
      auditCommand(auditRecord("audit-1")), outboxCommand(outboxRecord("o1", "key-1")),
      idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "fp", token: "tok" }), cacheGenerationCommand("tag"),
    ])
    expect(results.map((entry) => entry.kind)).toEqual(["update", "audit", "outbox", "idempotencyCommit", "cacheGeneration"])
    expect(count("dx_audit")).toBe(1)
    expect(count("dx_outbox")).toBe(1)
    expect(all("SELECT status FROM dx_idempotency")).toEqual([{ status: "business-committed" }])
    expect(all("SELECT tag, generation FROM dx_tag_generations")).toEqual([{ tag: "tag", generation: 1 }])
  })

  it("a lost idempotency reservation fails the unit and writes nothing", async () => {
    const { provider, d1, all, count, seed } = build()
    seed("a")
    d1.sqlite.exec("INSERT INTO dx_idempotency (id, scope, key, fingerprint, token, status) VALUES ('i1', 's', 'k', 'fp', 'tok', 'in-progress')")
    await expect(provider.executeSemanticAtomicBatch([
      updateCommand({ entity: ref, id: "a", values: { name: "x" } }), auditCommand(auditRecord("audit-1")),
      idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "fp", token: "someone-elses" }),
    ])).rejects.toBeInstanceOf(ConflictError)
    expect(all("SELECT name FROM dx_items")).toEqual([{ name: "a" }])
    expect(count("dx_audit")).toBe(0)
  })

  it("replays a committed unit without applying anything twice", async () => {
    const { provider, d1, all, count, seed } = build()
    seed("a")
    d1.sqlite.exec("INSERT INTO dx_idempotency (id, scope, key, fingerprint, token, status) VALUES ('i1', 's', 'k', 'fp', 'tok', 'in-progress')")
    const unit = (name: string) => [updateCommand({ entity: ref, id: "a", values: { name } }), outboxCommand(outboxRecord("o1", "key-1")), idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "fp", token: "tok" })]
    await provider.executeSemanticAtomicBatch(unit("first"))
    const replay = await provider.executeSemanticAtomicBatch(unit("second"))
    expect(replay).toEqual([{ kind: "update", result: { affectedRows: 0, replayed: true } }, { kind: "outbox", result: { applied: false, replayed: true } }, { kind: "idempotencyCommit", result: { applied: false, replayed: true } }])
    expect(all("SELECT name, version FROM dx_items")).toEqual([{ name: "first", version: 2 }])
    expect(count("dx_outbox")).toBe(1)
  })

  it("validates every command before it touches the database", async () => {
    const { provider, count, seed } = build()
    seed("a")
    await expect(provider.executeSemanticAtomicBatch([auditCommand(auditRecord("audit-1")), { version: 1, kind: "update", entity: ref, id: "a", values: { nope: 1 } } as unknown as AtomicBatchCommand])).rejects.toBeInstanceOf(ValidationError)
    expect(count("dx_audit")).toBe(0)
  })

  it("composes with the tenant-scoped wrapper: another tenant's row is a miss, a foreign insert is refused", async () => {
    const { provider, all, seed } = build()
    seed("mine", "t1")
    seed("theirs", "t2")
    const scoped = createTenantScopedPersistenceProvider(provider, "t1") as unknown as SemanticAtomicBatchProvider
    await scoped.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "n", name: "new" } }), updateCommand({ entity: ref, id: "mine", values: { name: "x" } })])
    await expect(scoped.executeSemanticAtomicBatch([updateCommand({ entity: ref, id: "theirs", values: { name: "stolen" } })])).rejects.toBeInstanceOf(ConflictError)
    await expect(scoped.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "z", tenantId: "t2", name: "z" } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
    expect(all("SELECT id, tenant_id AS t, name FROM dx_items ORDER BY id")).toEqual([{ id: "mine", t: "t1", name: "x" }, { id: "n", t: "t1", name: "new" }, { id: "theirs", t: "t2", name: "theirs" }])
  })
})
