import { describe, expect, it, vi } from "vitest"
import { Predicate, TenantScopeViolationError } from "../../domain"
import { encodeExecutionScopeId } from "../../domain/executionScope"
import { createSemanticTestProvider } from "../../operation/__tests__/semanticBatchTestProvider"
import {
  auditCommand, cacheGenerationCommand, checkCommand, deleteCommand, idempotencyCommitCommand, insertCommand, normalizeAtomicBatchEntity, outboxCommand, supportsSemanticAtomicBatch, updateCommand,
  type AtomicBatchCommand, type SemanticAtomicBatchProvider,
} from "../atomicBatchCommands"
import { createTenantScopedPersistenceProvider, encodeTenantCacheTag } from "../scoped"

const entity = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "status", "version"] }
const globalEntity = { name: "globals", fields: ["id", "status"] }
const actor = { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never
const audit = (tenantId: string | null) => auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId, actor, oldValue: null, newValue: null })

function setup() {
  const base = createSemanticTestProvider({ rows: [{ id: "1", tenantId: "tenant-a", status: "open", version: 1 }, { id: "2", tenantId: "tenant-b", status: "open", version: 1 }] })
  const spy = vi.spyOn(base, "executeSemanticAtomicBatch")
  const scoped = createTenantScopedPersistenceProvider(base, "tenant-a")
  if (!supportsSemanticAtomicBatch(scoped)) throw new Error("expected a semantic tenant provider")
  return { base, scoped: scoped as SemanticAtomicBatchProvider, spy }
}

describe("tenant-scoped semantic atomic batch", () => {
  it("forwards the capability and runs commands for its own tenant", async () => {
    const { scoped, base } = setup()
    expect(scoped.capabilities.semanticAtomicBatch).toBe(true)
    await scoped.executeSemanticAtomicBatch([updateCommand({ entity, id: "1", values: { status: "x" } })])
    expect(base.tables.rows![0]!.status).toBe("x")
  })

  it("is not offered when the base provider has no semantic capability", () => {
    const plain = { dialect: "t", capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }, repository: () => { throw new Error("unused") } }
    const scoped = createTenantScopedPersistenceProvider(plain, "tenant-a")
    expect(supportsSemanticAtomicBatch(scoped)).toBe(false)
    expect((scoped as { executeSemanticAtomicBatch?: unknown }).executeSemanticAtomicBatch).toBeUndefined()
  })

  it("injects the tenant field on insert and verifies a supplied one", async () => {
    const { scoped, spy } = setup()
    await scoped.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "3", status: "n" } })])
    expect(spy.mock.calls[0]![0][0]).toMatchObject({ kind: "insert", values: { id: "3", tenantId: "tenant-a" } })
    await scoped.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "4", tenantId: "tenant-a" } })])
    await expect(scoped.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "5", tenantId: "tenant-b" } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
  })

  it("ANDs the tenant predicate into update and delete conditions, keeping the caller's own condition", async () => {
    const { scoped, spy, base } = setup()
    await scoped.executeSemanticAtomicBatch([updateCommand({ entity, id: "1", condition: Predicate.eq("status", "open"), values: { status: "x" } })])
    const [update] = spy.mock.calls[0]![0] as [Extract<AtomicBatchCommand, { kind: "update" }>]
    expect(update.condition).toEqual(Predicate.and(Predicate.eq("status", "open"), Predicate.eq("tenantId", "tenant-a")))
    await scoped.executeSemanticAtomicBatch([deleteCommand({ entity, id: "1" })])
    const [del] = spy.mock.calls[1]![0] as [Extract<AtomicBatchCommand, { kind: "delete" }>]
    expect(del.condition).toEqual(Predicate.eq("tenantId", "tenant-a"))
    expect(base.tables.rows!.map((row) => row.id)).toEqual(["2"])
  })

  it("ANDs the tenant predicate into a check, so another tenant's row fails it, and refuses a global entity", async () => {
    const { scoped, spy, base } = setup()
    await scoped.executeSemanticAtomicBatch([checkCommand({ entity, id: "1", condition: Predicate.eq("status", "open") })])
    const [check] = spy.mock.calls[0]![0] as [Extract<AtomicBatchCommand, { kind: "check" }>]
    expect(check.condition).toEqual(Predicate.and(Predicate.eq("status", "open"), Predicate.eq("tenantId", "tenant-a")))
    await expect(scoped.executeSemanticAtomicBatch([checkCommand({ entity, id: "2" })])).rejects.toThrow("batch condition did not match")
    await expect(scoped.executeSemanticAtomicBatch([checkCommand({ entity: globalEntity, id: "1" })])).rejects.toThrow(/Check refused: global entity "globals" cannot be checked/)
    await expect(scoped.executeSemanticAtomicBatch([deleteCommand({ entity: globalEntity, id: "1" })])).rejects.toThrow(/Write refused: global entity "globals" cannot be written/)
    expect(base.tables.rows!.map((row) => row.version)).toEqual([1, 1])
  })

  it("never touches another tenant's row: its update or delete fails the batch", async () => {
    const { scoped, base } = setup()
    await expect(scoped.executeSemanticAtomicBatch([updateCommand({ entity, id: "2", values: { status: "stolen" } })])).rejects.toThrow()
    await expect(scoped.executeSemanticAtomicBatch([deleteCommand({ entity, id: "2" })])).rejects.toThrow()
    expect(base.tables.rows![1]).toMatchObject({ id: "2", status: "open" })
  })

  it("refuses an update that sets the tenant field, before any I/O", async () => {
    const { scoped, spy } = setup()
    await expect(scoped.executeSemanticAtomicBatch([updateCommand({ entity, id: "1", values: { tenantId: "tenant-b" } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
    expect(spy).not.toHaveBeenCalled()
  })

  it("refuses a global entity, before any I/O", async () => {
    const { scoped, spy } = setup()
    for (const command of [insertCommand({ entity: globalEntity, values: { id: "1" } }), updateCommand({ entity: globalEntity, id: "1", values: { status: "x" } }), deleteCommand({ entity: globalEntity, id: "1" })]) {
      await expect(scoped.executeSemanticAtomicBatch([command])).rejects.toBeInstanceOf(TenantScopeViolationError)
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it("a violating command anywhere in the list stops the whole list before any I/O", async () => {
    const { scoped, spy } = setup()
    await expect(scoped.executeSemanticAtomicBatch([
      updateCommand({ entity, id: "1", values: { status: "x" } }),
      insertCommand({ entity, values: { id: "9", tenantId: "tenant-b" } }),
    ])).rejects.toBeInstanceOf(TenantScopeViolationError)
    expect(spy).not.toHaveBeenCalled()
  })

  it("binds audit records to the tenant and refuses another tenant's", async () => {
    const { scoped, spy } = setup()
    await scoped.executeSemanticAtomicBatch([audit(null)])
    expect(spy.mock.calls[0]![0][0]).toMatchObject({ kind: "audit", record: { tenantId: "tenant-a" } })
    await expect(scoped.executeSemanticAtomicBatch([audit("tenant-b")])).rejects.toBeInstanceOf(TenantScopeViolationError)
  })

  it("asserts outbox scope, cache tags and idempotency scopes", async () => {
    const { scoped, spy } = setup()
    const scopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: "tenant-a" })
    const outbox = (tenantId: string) => outboxCommand({
      id: "o1", type: "t", version: 1, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: {}, tenantId,
      scope: { kind: "tenant", tenantId }, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId }),
    } as never)
    await scoped.executeSemanticAtomicBatch([outbox("tenant-a")])
    await expect(scoped.executeSemanticAtomicBatch([outbox("tenant-b")])).rejects.toBeInstanceOf(TenantScopeViolationError)
    await scoped.executeSemanticAtomicBatch([cacheGenerationCommand(encodeTenantCacheTag("tenant-a", "rows"))])
    for (const tag of ["rows", encodeTenantCacheTag("tenant-b", "rows")]) {
      await expect(scoped.executeSemanticAtomicBatch([cacheGenerationCommand(tag)])).rejects.toBeInstanceOf(TenantScopeViolationError)
    }
    const commit = (scope: string) => idempotencyCommitCommand({ scope, key: "k", fingerprint: "f", token: "t" })
    await scoped.executeSemanticAtomicBatch([commit(`${scopeId}:route`)])
    await expect(scoped.executeSemanticAtomicBatch([commit("other")])).rejects.toBeInstanceOf(TenantScopeViolationError)
    expect(spy).toHaveBeenCalledTimes(3)
  })

  it("re-validates a hand-built command instead of trusting it", async () => {
    const { scoped, spy } = setup()
    await expect(scoped.executeSemanticAtomicBatch([{ version: 1, kind: "update", entity, id: "1", values: { nope: 1 } } as never])).rejects.toThrow(/Invalid atomic-batch command/)
    expect(spy).not.toHaveBeenCalled()
  })

  it("returns an already-scoped provider for the same tenant unchanged and keeps semantic through rescoping", () => {
    const { scoped } = setup()
    expect(createTenantScopedPersistenceProvider(scoped, "tenant-a")).toBe(scoped)
  })

  it("the entity reference carries and validates tenantField", () => {
    expect(normalizeAtomicBatchEntity(entity).tenantField).toBe("tenantId")
    expect(() => normalizeAtomicBatchEntity({ ...entity, tenantField: "missing" })).toThrow(/tenantField must be one of entity.fields/)
    expect(normalizeAtomicBatchEntity(globalEntity).tenantField).toBeUndefined()
  })
})
