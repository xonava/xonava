import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, Predicate, TenantScopeViolationError, evaluatePredicate, type PredicateNode } from "../../domain"
import { prepareIncludes, resolveIncludePlan } from "../../entity"
import { includeGraph } from "../../entity/__tests__/includeFixture"
import { createTenantScopedPersistenceProvider, type EntityDescriptor, type PersistenceProvider } from "../../persistence"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan, type AuthorizedExecutionPlan } from "../../security"
import { createPlanIncludeReader } from "../planIncludeReader"

type Row = Record<string, unknown>

const principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
const identity = { actor: principal, subject: principal }
const capabilities = { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 } as const

function readPlan(options: { identity?: typeof identity; tenantId?: string; fields: string[]; predicate?: PredicateNode; masks?: string[] }) {
  return createAuthorizedExecutionPlan({
    identity: options.identity ?? identity, scope: { kind: "tenant", tenantId: options.tenantId ?? "t1" }, action: "read", operationKind: "read",
    readableFields: new Set(options.fields), writableFields: new Set(),
    obligations: (options.masks ?? []).map((field) => ({ kind: "mask", field, strategy: "redact" })), dynamicFacts: [],
    policy: { key: "policy", version: 1, digest: "a".repeat(64) },
    ...(options.predicate ? { mandatoryResourcePredicate: options.predicate } : {}),
  } as never)
}

/** A provider over plain rows that applies only the filter it is given: scoping is the code under test's job. */
function memoryProvider(data: Record<string, Row[]>, options: { ignoreFilter?: boolean } = {}): { provider: PersistenceProvider; filters: PredicateNode[] } {
  const filters: PredicateNode[] = []
  const provider = {
    dialect: "memory", capabilities,
    repository: (entity: EntityDescriptor<Row>) => ({
      findMany: async (query?: { filter?: PredicateNode; pagination?: { page: number; pageSize: number } }) => {
        if (query?.filter) filters.push(query.filter)
        const rows = (data[entity.name] ?? []).filter((row) => options.ignoreFilter || !query?.filter || evaluatePredicate(row, query.filter)).sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)
        const pageSize = query?.pagination?.pageSize ?? 100
        return { rows: rows.slice(((query?.pagination?.page ?? 1) - 1) * pageSize, (query?.pagination?.page ?? 1) * pageSize), page: query?.pagination?.page ?? 1, pageSize }
      },
    }),
  } as unknown as PersistenceProvider
  return { provider, filters }
}

const data = {
  organization: [{ id: "o1", tenantId: "t1", name: "Mine" }, { id: "o2", tenantId: "t2", name: "Theirs" }, { id: "o3", tenantId: "t1", name: "Hidden" }],
  user: [{ id: "u1", tenantId: "t1", orgId: "o1", name: "Ann", ranking: 1 }, { id: "u2", tenantId: "t1", orgId: "o2", name: "Bob", ranking: 2 }, { id: "u3", tenantId: "t1", orgId: "o3", name: "Cy", ranking: 3 }],
  post: [{ id: "p1", tenantId: "t1", authorId: "u1", title: "secret title" }],
}

async function includeVia(options: { provider?: PersistenceProvider; plans: Record<string, AuthorizedExecutionPlan>; paths?: string[]; parents?: Row[]; ignoreFilter?: boolean }) {
  const graph = includeGraph()
  const { provider } = options.provider ? { provider: options.provider } : memoryProvider(data, options.ignoreFilter ? { ignoreFilter: true } : {})
  const persistence = createTenantScopedPersistenceProvider(provider, "t1")
  const reader = createPlanIncludeReader({ persistence, planFor: (target) => { const plan = options.plans[target.entity.name]; if (!plan) throw new ForbiddenError("no plan"); return plan } })
  const prepared = await prepareIncludes({ plan: resolveIncludePlan(graph.user, "list", options.paths ?? ["org"]), reader })
  return prepared.attach(options.parents ?? data.user)
}

describe("createPlanIncludeReader", () => {
  const orgPlan = readPlan({ fields: ["id", "name"] })

  it("reads each target through its own plan and exposes only the plan's readable fields", async () => {
    const result = await includeVia({ plans: { organization: orgPlan, post: readPlan({ fields: ["id", "title"] }) }, paths: ["org", "posts"] })
    expect(result[0]!.org).toEqual({ id: "o1", name: "Mine" })
    expect(Object.keys(result[0]!.org as object)).toEqual(["id", "name"])
    expect(Object.hasOwn(result[0]!.org as object, "tenantId")).toBe(false)
    expect(result[0]!.posts).toEqual([{ id: "p1", title: "secret title" }])
  })

  it("requires an API key to hold read on the include target, whatever its plan allows", async () => {
    const keyed = (actions: string[]) => {
      const key = { id: "svc", kind: "service", authentication: { kind: "authenticated", method: "xonava-api-key", authenticatedAt: "2026-09-10T00:00:00.000Z", restriction: { keyId: "k", operations: [], actions } } } as never
      return { actor: key, subject: key }
    }
    const plan = (actions: string[]) => ({ organization: readPlan({ identity: keyed(actions), fields: ["id", "name"] }) })
    await expect(includeVia({ plans: plan([]) })).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
    const moduleKey = await includeVia({ plans: plan([]) }).catch((error: Error) => /[\w.-]+:read/.exec(error.message)?.[0])
    expect(moduleKey).toBeDefined()
    await expect(includeVia({ plans: plan([moduleKey as string]) })).resolves.toHaveLength(3)
  })

  it("applies the target plan's row predicate: a row the plan does not permit is omitted", async () => {
    const result = await includeVia({ plans: { organization: readPlan({ fields: ["id", "name"], predicate: Predicate.neq("id", "o3") }) } })
    expect(result.map((row) => (row.org as Row | null)?.id ?? null)).toEqual(["o1", null, null])
  })

  it("applies the tenant scope to an included entity: a cross-tenant row is omitted", async () => {
    const result = await includeVia({ plans: { organization: orgPlan } })
    expect(result[1]!.org).toBeNull()
  })

  it("fails closed when an adapter ignores the tenant filter and returns another tenant's row", async () => {
    await expect(includeVia({ plans: { organization: orgPlan }, ignoreFilter: true })).rejects.toThrow(TenantScopeViolationError)
  })

  it("rechecks the plan predicate on every returned row (a pushdown that is ignored is never trusted)", async () => {
    const { provider } = memoryProvider(data, { ignoreFilter: true })
    const tenantOnly = { ...provider, repository: (entity: EntityDescriptor<Row>) => { const repo = provider.repository(entity as never) as { findMany: (options?: unknown) => Promise<{ rows: Row[] }> }; return { ...repo, findMany: async (options?: unknown) => { const result = await repo.findMany(options); return { ...result, rows: result.rows.filter((row) => row.tenantId === "t1") } } } } } as unknown as PersistenceProvider
    await expect(includeVia({ provider: tenantOnly, plans: { organization: readPlan({ fields: ["id"], predicate: Predicate.eq("id", "o1") }) } })).rejects.toThrow(/authorization predicate/)
  })

  it("masks fields the plan masks", async () => {
    const result = await includeVia({ plans: { organization: readPlan({ fields: ["id", "name"], masks: ["name"] }) } })
    expect(result[0]!.org).toEqual({ id: "o1", name: "[REDACTED]" })
  })

  it("refuses the whole read when a target has no plan, before reading anything", async () => {
    const { provider, filters } = memoryProvider(data)
    await expect(includeVia({ provider, plans: { organization: orgPlan }, paths: ["org", "posts"] })).rejects.toThrow(ForbiddenError)
    expect(filters).toHaveLength(0)
  })

  it("keeps the key of a related row out of the response while grouping by it", async () => {
    const result = await includeVia({ plans: { organization: readPlan({ fields: ["name"] }) } })
    expect(result[0]!.org).toEqual({ name: "Mine" })
  })

  it("refuses a read before authorize()", async () => {
    const reader = createPlanIncludeReader({ persistence: createTenantScopedPersistenceProvider(memoryProvider(data).provider, "t1"), planFor: () => orgPlan })
    const node = resolveIncludePlan(includeGraph().user, "list", ["org"]).nodes[0]!
    await expect(reader.readPage({ node, keys: ["o1"], page: 1, pageSize: 10 })).rejects.toThrow(ConfigurationError)
  })

  describe("a plan is evidence, not a claim", () => {
    const forged = (plan: AuthorizedExecutionPlan) => [
      ["a structural copy", { ...plan }],
      ["a JSON round trip", JSON.parse(JSON.stringify({ ...plan, readableFields: [...plan.readableFields], writableFields: [] }))],
      ["a cast object", { operationKind: "read", readableFields: new Set(["id", "tenantId", "name"]), writableFields: new Set(), obligations: [], dynamicFacts: [], scope: { kind: "tenant", tenantId: "t1" } }],
    ] as const
    for (const [label, plan] of forged(orgPlan)) {
      it(`refuses ${label}`, async () => {
        await expect(includeVia({ plans: { organization: plan as never } })).rejects.toThrow(/framework authorization plan/)
      })
    }

    it("refuses a mutation plan", async () => {
      const mutation = createUnrestrictedMutationPlan({ identity, scope: { kind: "tenant", tenantId: "t1" }, writableFields: new Set(["name"]) })
      await expect(includeVia({ plans: { organization: mutation } })).rejects.toThrow(/read authorization plan/)
    })

    it("refuses a plan for another tenant", async () => {
      await expect(includeVia({ plans: { organization: readPlan({ tenantId: "t2", fields: ["id"] }) } })).rejects.toThrow(TenantScopeViolationError)
    })

    it("refuses a tenant plan over persistence that is not tenant-scoped", async () => {
      const reader = createPlanIncludeReader({ persistence: memoryProvider(data).provider, planFor: () => orgPlan })
      await expect(reader.authorize(includeGraph().organization)).rejects.toThrow(TenantScopeViolationError)
    })

    it("refuses a non-tenant plan over tenant-scoped persistence", async () => {
      const platform = createAuthorizedExecutionPlan({ identity, scope: { kind: "platform", platformKey: "p" }, action: "read", operationKind: "read", readableFields: new Set(["id"]), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "policy", version: 1, digest: "a".repeat(64) } } as never)
      const reader = createPlanIncludeReader({ persistence: createTenantScopedPersistenceProvider(memoryProvider(data).provider, "t1"), planFor: () => platform })
      await expect(reader.authorize(includeGraph().organization)).rejects.toThrow(TenantScopeViolationError)
    })
  })

  describe("scope matching and query shape", () => {
    const platform = () => createAuthorizedExecutionPlan({ identity, scope: { kind: "platform", platformKey: "p" }, action: "read", operationKind: "read", readableFields: new Set(["id"]), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "policy", version: 1, digest: "a".repeat(64) } } as never)

    it("accepts a platform plan over persistence that is not tenant-scoped", async () => {
      const reader = createPlanIncludeReader({ persistence: memoryProvider(data).provider, planFor: () => platform() })
      await expect(reader.authorize(includeGraph().organization)).resolves.toBeUndefined()
    })

    it("accepts a tenant plan over the matching tenant-scoped persistence", async () => {
      const reader = createPlanIncludeReader({ persistence: createTenantScopedPersistenceProvider(memoryProvider(data).provider, "t1"), planFor: () => orgPlan })
      await expect(reader.authorize(includeGraph().organization)).resolves.toBeUndefined()
    })

    it("explains each refusal", async () => {
      const tenantPersistence = createTenantScopedPersistenceProvider(memoryProvider(data).provider, "t1")
      await expect(createPlanIncludeReader({ persistence: tenantPersistence, planFor: () => readPlan({ tenantId: "t2", fields: ["id"] }) }).authorize(includeGraph().organization)).rejects.toThrow('Include target "organization" refused: its plan scope does not match the request persistence, so rows of another scope could be read. Fix: authorize the target with the same tenant scope as the request.')
      await expect(createPlanIncludeReader({ persistence: tenantPersistence, planFor: () => platform() }).authorize(includeGraph().organization)).rejects.toThrow('Include target "organization" refused: its plan scope does not match the request persistence, so rows of another scope could be read. Fix: authorize the target with the same tenant scope as the request.')
      const reader = createPlanIncludeReader({ persistence: tenantPersistence, planFor: () => orgPlan })
      const node = resolveIncludePlan(includeGraph().user, "list", ["org"]).nodes[0]!
      await expect(reader.readPage({ node, keys: ["o1"], page: 1, pageSize: 10 })).rejects.toThrow(/Include target "organization" was read before it was authorized/)
    })

    it("asks the repository for one offset page of the requested keys, sorted by the primary key ascending", async () => {
      const queries: Array<{ filter?: PredicateNode; sort?: unknown; pagination?: unknown }> = []
      const base = memoryProvider(data).provider
      const recording = { ...base, repository: (entity: EntityDescriptor<Row>) => { const repo = base.repository(entity as never) as { findMany: (query?: never) => Promise<unknown> }; return { ...repo, findMany: (query?: never) => { queries.push(query as never); return repo.findMany(query) } } } } as unknown as PersistenceProvider
      const reader = createPlanIncludeReader({ persistence: createTenantScopedPersistenceProvider(recording, "t1"), planFor: () => orgPlan })
      const graph = includeGraph()
      await reader.authorize(graph.organization)
      const node = resolveIncludePlan(graph.user, "list", ["org"]).nodes[0]!
      const page = await reader.readPage({ node, keys: ["o1", "o3"], page: 2, pageSize: 7 })
      expect(page.pageSize).toBe(7)
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sort).toEqual([{ field: "id", direction: "asc" }])
      expect(queries[0]!.pagination).toEqual({ kind: "offset", page: 2, pageSize: 7 })
      expect(JSON.stringify(queries[0]!.filter)).toContain("o3")
    })
  })
})
