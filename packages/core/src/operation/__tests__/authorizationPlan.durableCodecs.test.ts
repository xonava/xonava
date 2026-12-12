import { describe, expect, it, vi } from "vitest"
import { ForbiddenError, PersistenceError, Predicate, type PredicateNode } from "../../domain"
import type { PersistenceProvider } from "../../persistence"
import { codecRegistry, ledgerEntity } from "../../persistence/__tests__/durableCodecFixtures"
import { createAuthorizedExecutionPlan } from "../../security"
import { insertCommand } from "../../persistence"
import { constrainSemanticCommands, createPlanConstrainedPersistenceProvider } from "../authorizationPlanEnforcement"

const principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const capabilities = { interactiveTransactions: false, atomicBatch: false, durableCodecs: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 } as const
const MIN = "00000000000000001000"
const entity = ledgerEntity()

function plan(kind: "read" | "mutation", mandatoryResourcePredicate: PredicateNode) {
  return createAuthorizedExecutionPlan({
    identity: { actor: principal, subject: principal }, scope, action: "ledger.act", operationKind: kind,
    readableFields: new Set(["id", "price"]), writableFields: new Set(["id", "price", "label"]), obligations: [], dynamicFacts: [],
    policy: { key: "policy", version: 1, digest: "a".repeat(64) }, mandatoryResourcePredicate,
  } as never)
}

function setup(kind: "read" | "mutation", predicate: PredicateNode, row: Record<string, unknown>) {
  const calls = { findMany: vi.fn(async (_options?: unknown) => ({ rows: [{ ...row }], page: 1, pageSize: 10 })), insert: vi.fn(async (data: object) => ({ ...row, ...data })), updateOneWhereReturning: vi.fn(async (_filter: unknown, data: object) => ({ ...row, ...data })) }
  // The inner repository speaks the domain form, as an adapter's does.
  const base = { dialect: "test", capabilities, repository: () => ({ findById: async () => ({ ...row }), ...calls, update: async () => ({}), delete: async () => undefined }) } as unknown as PersistenceProvider
  const repository = createPlanConstrainedPersistenceProvider(base, plan(kind, predicate)).repository(entity as never) as unknown as Record<string, (...args: unknown[]) => Promise<any>>
  return { repository, calls }
}

describe("a plan whose mandatory predicate compares a codec field", () => {
  const atLeast = Predicate.gte("price", MIN)

  it("rechecks a returned row in the encoded form the predicate is written in", async () => {
    const permitted = setup("read", atLeast, { id: "a", price: 5000n })
    expect((await permitted.repository.findMany!({})).rows).toEqual([{ id: "a", price: 5000n }])
    expect(await permitted.repository.findById!("a")).toEqual({ id: "a", price: 5000n })
    const disagreeing = setup("read", atLeast, { id: "a", price: 999n })
    await expect(disagreeing.repository.findMany!({})).rejects.toBeInstanceOf(PersistenceError)
    expect(await disagreeing.repository.findById!("a")).toBeNull()
  })

  it("checks an insert's values and the post-image of an update in the encoded form", async () => {
    const { repository, calls } = setup("mutation", atLeast, { id: "a", price: 5000n })
    await expect(repository.insert!({ id: "b", price: 999n })).rejects.toBeInstanceOf(ForbiddenError)
    expect(calls.insert).not.toHaveBeenCalled()
    await expect(repository.insert!({ id: "b", price: 2000n })).resolves.toMatchObject({ price: 2000n })
    await expect(repository.updateOneWhereReturning!(Predicate.eq("id", "a"), { price: 999n })).rejects.toBeInstanceOf(ForbiddenError)
    expect(calls.updateOneWhereReturning).not.toHaveBeenCalled()
    await expect(repository.updateOneWhereReturning!(Predicate.eq("id", "a"), { price: 7000n })).resolves.toMatchObject({ price: 7000n })
  })

  it("a codec that cannot encode a row fails the recheck closed", async () => {
    const { repository } = setup("read", atLeast, { id: "a", price: -1n })
    await expect(repository.findMany!({})).rejects.toBeInstanceOf(PersistenceError)
    expect(codecRegistry.cents).toBeDefined()
  })

  it("leaves a missing row and a count alone, and refuses a semantic insert the plan does not permit, with the plan's message", async () => {
    const { repository } = setup("read", atLeast, { id: "a", price: 5000n })
    const missing = createPlanConstrainedPersistenceProvider({ dialect: "test", capabilities, repository: () => ({ findById: async () => null, findMany: async () => ({ rows: [], page: 1, pageSize: 10 }) }) } as never, plan("read", atLeast)).repository(entity as never) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    expect(await missing.findById!("zzz")).toBeNull()
    expect(repository).toBeDefined()
    const insert = (price: string) => constrainSemanticCommands([insertCommand({ entity: { name: "ledger", primaryKey: "id", fields: ["id", "price", "label"] }, values: { id: "n", price, label: "x" } })], plan("mutation", atLeast))
    expect(() => insert("00000000000000000999")).toThrow("Authorization plan resource predicate does not permit this insert.")
    expect(() => insert("00000000000000002000")).not.toThrow()
  })
})
