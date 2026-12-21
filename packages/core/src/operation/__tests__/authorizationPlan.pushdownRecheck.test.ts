import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, PersistenceError, Predicate, encodeExecutionScopeId } from "../../domain"
import type { PersistenceProvider } from "../../persistence"
import { stripWidenedFields, widenProjection } from "../../persistence/projectionWidening"
import { createAuthorizedExecutionPlan } from "../../security"
import { createPlanConstrainedPersistenceProvider } from "../authorizationPlanEnforcement"

const principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const capabilities = { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 } as const

function plan(mandatoryResourcePredicate: ReturnType<typeof Predicate.eq> | ReturnType<typeof Predicate.and> | ReturnType<typeof Predicate.or>) {
  return createAuthorizedExecutionPlan({
    identity: { actor: principal, subject: principal }, scope, action: "records.read", operationKind: "read",
    readableFields: new Set(["id", "n"]), writableFields: new Set(), obligations: [], dynamicFacts: [],
    policy: { key: "policy", version: 1, digest: "a".repeat(64) }, mandatoryResourcePredicate,
  } as never)
}

function setup(rows: readonly object[], predicate: Parameters<typeof plan>[0]) {
  const findMany = vi.fn(async (_options?: unknown) => ({ rows: [...rows], rowCount: rows.length, page: 1, pageSize: 10 }))
  const countUpTo = vi.fn(async (_filter: unknown, _limit: number) => 3)
  const base = { dialect: "test", capabilities, repository: () => ({ findById: async () => null, findMany, countUpTo, insert: async () => ({}), update: async () => ({}), delete: async () => undefined }) } as unknown as PersistenceProvider
  const repository = createPlanConstrainedPersistenceProvider(base, plan(predicate)).repository({ name: "doc", fields: {} } as never) as unknown as {
    findMany(options?: unknown): Promise<{ rows: unknown[]; rowCount?: number }>
    countUpTo(filter: unknown, limit: number): Promise<number>
  }
  return { repository, findMany, countUpTo }
}

describe("projection widening helper", () => {
  it("adds only the missing fields and strips exactly those", () => {
    const widened = widenProjection({ projection: { fields: ["id", "a"] } }, ["a", "b", "c"])
    expect(widened.options?.projection?.fields).toEqual(["id", "a", "b", "c"])
    expect([...widened.stripFields]).toEqual(["b", "c"])
    expect(stripWidenedFields({ id: 1, a: 2, b: 3, c: 4 }, widened.stripFields)).toEqual({ id: 1, a: 2 })
  })

  it("leaves a query without a projection, or one that already has every field, untouched", () => {
    const full = { filter: Predicate.eq("a", 1) }
    expect(widenProjection(full, ["a"])).toEqual({ options: full, stripFields: new Set() })
    expect(widenProjection(undefined, ["a"]).options).toBeUndefined()
    const covered = { projection: { fields: ["a"] } }
    expect(widenProjection(covered, ["a"]).options).toBe(covered)
    const row = { a: 1 }
    expect(stripWidenedFields(row, new Set())).toBe(row)
    expect(stripWidenedFields(null, new Set(["a"]))).toBeNull()
    expect(stripWidenedFields("text", new Set(["a"]))).toBe("text")
  })
})

describe("findMany fail-closed recheck", () => {
  it("widens the projection with every predicate field and returns exactly the requested projection", async () => {
    const predicate = Predicate.and(Predicate.eq("owner", "u1"), Predicate.or(Predicate.gt("n", 1), Predicate.not(Predicate.isNull("tier"))))
    const { repository, findMany } = setup([{ id: "a", owner: "u1", n: 5, tier: null }, { id: "b", owner: "u1", n: 0, tier: "x" }], predicate)
    const result = await repository.findMany({ projection: { fields: ["id"] } })
    expect(result.rows).toEqual([{ id: "a" }, { id: "b" }])
    expect(result.rowCount).toBe(2)
    expect((findMany.mock.calls[0]![0] as { projection: { fields: string[] } }).projection.fields).toEqual(["id", "owner", "n", "tier"])
  })

  it("does not widen a projection the caller did not give, and keeps fields the caller asked for", async () => {
    const { repository, findMany } = setup([{ id: "a", n: 5 }], Predicate.gt("n", 1))
    expect((await repository.findMany({})).rows).toEqual([{ id: "a", n: 5 }])
    expect((findMany.mock.calls[0]![0] as Record<string, unknown>).projection).toBeUndefined()
    expect((await repository.findMany({ projection: { fields: ["id", "n"] } })).rows).toEqual([{ id: "a", n: 5 }])
  })

  it("never trusts a row that omits a predicate field, whichever row it is", async () => {
    const { repository } = setup([{ id: "a", n: 5 }, { id: "b" }], Predicate.gt("n", 1))
    await expect(repository.findMany({ projection: { fields: ["id"] } })).rejects.toThrow(ConfigurationError)
  })

  it("names neither the field, the value nor the predicate in its errors", async () => {
    const secret = "tenant-secret-value"
    const missing = setup([{ id: "a" }], Predicate.eq("ownerField", secret))
    const missingError = await missing.repository.findMany({ projection: { fields: ["id"] } }).catch((error: Error) => error)
    expect(missingError).toBeInstanceOf(ConfigurationError)
    expect((missingError as Error).message).toBe("Repository result refused: the row lacks the fields needed to recheck it against the authorization predicate. Fix: include every field the authorization predicate reads in the projection.")
    const disagree = setup([{ id: "a", ownerField: "other" }], Predicate.eq("ownerField", secret))
    const disagreeError = await disagree.repository.findMany({}).catch((error: Error) => error)
    expect(disagreeError).toBeInstanceOf(PersistenceError)
    expect((disagreeError as Error).message).toBe("Repository result refused: a returned row fails the authorization predicate, so the adapter did not apply it. Fix: make the adapter filter by the plan predicate, and run the adapter conformance tests.")
    for (const error of [missingError, disagreeError] as Error[]) {
      expect(error.message).not.toContain("ownerField")
      expect(error.message).not.toContain(secret)
      expect(JSON.stringify((error as { details?: unknown }).details ?? null)).not.toContain(secret)
    }
  })

  it("rejects a non-object row", async () => {
    const { repository } = setup([null as never], Predicate.gt("n", 1))
    await expect(repository.findMany({})).rejects.toThrow(ConfigurationError)
  })

  it("throws on a database/oracle disagreement instead of dropping the row (PostgreSQL orders NaN above every number)", async () => {
    const { repository } = setup([{ id: "ok", n: 5 }, { id: "nan", n: Number.NaN }], Predicate.gt("n", 1))
    await expect(repository.findMany({ projection: { fields: ["id"] } })).rejects.toThrow(PersistenceError)
  })

  it("rechecks bigint row values exactly, not as UNKNOWN", async () => {
    const ok = setup([{ id: "a", n: 5n }, { id: "b", n: 2n ** 70n }], Predicate.gt("n", 1))
    expect((await ok.repository.findMany({})).rows).toHaveLength(2)
    await expect(setup([{ id: "a", n: 1n }], Predicate.gt("n", 1)).repository.findMany({})).rejects.toThrow(PersistenceError)
    // Number beyond the safe-integer magnitude cannot be compared with a bigint exactly: UNKNOWN, so the row is not authorized.
    await expect(setup([{ id: "a", n: 2n ** 60n }], Predicate.gt("n", 2 ** 60)).repository.findMany({})).rejects.toThrow(PersistenceError)
  })

  it("rechecks cursor pages like any page: the required predicate holds for every row, the cursor predicate is pagination only", async () => {
    const { repository, findMany } = setup([{ id: "a", n: 5 }], Predicate.gt("n", 1))
    const pagination = { kind: "cursor", limit: 10, cursor: "opaque" }
    await repository.findMany({ pagination, projection: { fields: ["id"] }, filter: Predicate.lt("n", 100) })
    const sent = findMany.mock.calls[0]![0] as { pagination: unknown; filter: unknown; projection: { fields: string[] } }
    expect(sent.pagination).toBe(pagination)
    expect(sent.filter).toEqual(Predicate.and(Predicate.lt("n", 100), Predicate.gt("n", 1)))
    expect(sent.projection.fields).toEqual(["id", "n"])
    const { repository: bad } = setup([{ id: "a", n: 0 }], Predicate.gt("n", 1))
    await expect(bad.findMany({ pagination })).rejects.toThrow(PersistenceError)
  })

  it("pushes countUpTo down with the required predicate and nothing else (it cannot be rechecked)", async () => {
    const { repository, countUpTo } = setup([], Predicate.gt("n", 1))
    await expect(repository.countUpTo(undefined, 10)).resolves.toBe(3)
    expect(countUpTo).toHaveBeenCalledWith(Predicate.gt("n", 1), 10)
  })
})

describe("the plan-constrained repository is built once per entity", () => {
  it("asks the underlying provider once per entity and returns the same constrained repository", () => {
    const underlying = vi.fn(() => ({ findById: async () => null, findMany: async () => ({ rows: [], rowCount: 0, page: 1, pageSize: 10 }), countUpTo: async () => 0, insert: async () => ({}), update: async () => ({}), delete: async () => undefined }))
    const base = { dialect: "test", capabilities, repository: underlying } as unknown as PersistenceProvider
    const constrained = createPlanConstrainedPersistenceProvider(base, plan(Predicate.eq("tenantId", "tenant-1")))
    const doc = { name: "doc", fields: {} } as never
    const other = { name: "other", fields: {} } as never
    const first = constrained.repository(doc)
    expect(constrained.repository(doc)).toBe(first)
    expect(constrained.repository(other)).not.toBe(first)
    expect(constrained.repository(other)).toBe(constrained.repository(other))
    expect(underlying).toHaveBeenCalledTimes(2)
    // A second constrained provider has its own plan and its own repositories.
    const again = createPlanConstrainedPersistenceProvider(base, plan(Predicate.eq("tenantId", "tenant-2")))
    expect(again.repository(doc)).not.toBe(first)
    expect(underlying).toHaveBeenCalledTimes(3)
  })
})
