import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { ConfigurationError, evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { CRUD, type CrudRuntime } from "../crud"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

type Row = { id: string; tenantId: string; name: string; version: number }

/** A 25-row table behind a read-only tenant entity, served through CRUD() with the given entity pagination and runtime override. */
function build(entityPagination: Record<string, unknown> | undefined, runtimePagination: unknown, cursor = false, defaults?: unknown, runtimeOverrides: Record<string, unknown> = {}) {
  const rows: Row[] = Array.from({ length: 25 }, (_, index) => ({ id: `r${String(index).padStart(2, "0")}`, tenantId: "tenant-1", name: `n${index}`, version: 1 }))
  const select = (filter?: PredicateNode) => rows.filter((row) => !filter || evaluatePredicate(row, filter))
  const repository = {
    findById: vi.fn(async () => null),
    findOneWhere: vi.fn(async () => null),
    countUpTo: vi.fn(async (filter: PredicateNode | undefined, limit: number) => Math.min(select(filter).length, limit)),
    findMany: vi.fn(async (plan: { filter?: PredicateNode; pagination: { page: number; pageSize: number; includeTotal?: boolean; probeNextPage?: boolean } }) => {
      const { page, pageSize } = plan.pagination
      const all = select(plan.filter)
      return { rows: all.slice((page - 1) * pageSize, page * pageSize), ...(plan.pagination.includeTotal ? { rowCount: all.length } : {}), page, pageSize, ...(plan.pagination.probeNextPage ? { pageInfo: { kind: "offset", page, pageSize, hasNextPage: all.length > page * pageSize, hasPreviousPage: page > 1 } } : {}) }
    }),
  }
  const persistence = { dialect: "test", capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 }, repository: () => repository, runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => work(persistence) } as unknown as PersistenceProvider
  const entity = defineEntity<Row, { name: string }, { name: string }>({
    moduleKey: "http.pages",
    entity: { name: "page", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false,
    routes: { create: false, update: false, delete: false },
    listDefaults: { sortColumn: "id" }, sortableColumns: ["id"], filterableColumns: ["id"],
    validation: { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) },
    ...(entityPagination ? { pagination: entityPagination } : {}),
  } as never)
  const runtime = {
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), "http.pages"),
    scope: { scope: "tenant" },
    createPersistence: () => persistence,
    getCacheAdapter: vi.fn(),
    ...(cursor ? { cursorIntegrity: { sign: async () => new Uint8Array(32), verify: async () => true } } : {}),
    ...(runtimePagination !== undefined ? { pagination: runtimePagination } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...runtimeOverrides,
  } as unknown as CrudRuntime
  return { handlers: CRUD(entity as never, runtime), repository }
}

const list = async (handlers: ReturnType<typeof build>["handlers"], query = "") => {
  const response = await handlers.list(new Request(`https://example.test/pages${query}`))
  return { status: response.status, body: await response.json() as Record<string, any> }
}

describe("CRUD() list totals", () => {
  it("serves a bounded total by default", async () => {
    const { handlers, repository } = build(undefined, undefined)
    expect((await list(handlers)).body).toMatchObject({ rowCount: 25, rowCountCapped: false })
    expect(repository.countUpTo).toHaveBeenCalledWith(expect.anything(), 10_001, expect.anything())
  })

  it("takes the entity's declared settings", async () => {
    const { handlers } = build({ strategy: "offset", total: "bounded", totalCap: 20 }, undefined)
    expect((await list(handlers)).body).toMatchObject({ rowCount: 20, rowCountCapped: true })
    const none = build({ strategy: "offset", total: "none" }, undefined)
    expect((await list(none.handlers)).body).toMatchObject({ pageInfo: { kind: "offset", hasNextPage: true, hasPreviousPage: false } })
    expect(none.repository.countUpTo).not.toHaveBeenCalled()
  })

  it("lets the runtime override each setting the entity declares, and keep those it leaves out", async () => {
    const { handlers, repository } = build({ strategy: "offset", total: "exact", totalCap: 5, maxOffset: 10 }, { total: "none" })
    const { body } = await list(handlers)
    expect(body).not.toHaveProperty("rowCount")
    expect(repository.countUpTo).not.toHaveBeenCalled()
    // maxOffset is the entity's (10): page 3 of 10 starts at 20.
    expect((await list(handlers, "?page=3&pageSize=10")).status).toBe(400)
    const deeper = build({ strategy: "offset", maxOffset: 10 }, { maxOffset: 20, totalCap: 7 })
    expect((await list(deeper.handlers, "?page=3&pageSize=10")).body).toMatchObject({ rowCount: 7, rowCountCapped: true })
  })

  it("refuses runtime settings that are malformed, unknown, or meant for a cursor route, at construction", () => {
    expect(() => build(undefined, { total: "sometimes" })).toThrow(ConfigurationError)
    expect(() => build(undefined, { totalCap: 0 })).toThrow(/totalCap must be a whole number from 1/)
    expect(() => build(undefined, { maxOffset: -1 })).toThrow(/maxOffset must be a whole number from 0/)
    expect(() => build(undefined, { total: "none", nope: 1 })).toThrow(/unknown setting "nope"/)
    for (const bad of [null, "none", ["none"]]) expect(() => build(undefined, bad)).toThrow(/must be an object/)
    expect(() => build({ strategy: "cursor", uniqueFields: ["id"] }, { total: "none" }, true)).toThrow(/paginates by cursor.*Fix:/)
  })

  it("serves a cursor entity with no totals at all", async () => {
    const { handlers, repository } = build({ strategy: "cursor", uniqueFields: ["id"] }, undefined, true)
    const response = await handlers.list(new Request("https://example.test/pages?limit=5"))
    expect(response.status).toBe(200)
    expect(await response.json()).not.toHaveProperty("rowCount")
    expect(repository.countUpTo).not.toHaveBeenCalled()
  })
})

describe("CRUD() with runtime defaults", () => {
  it("runs a list with the application's page sizes and totals, and the entity's over them", async () => {
    const defaults = { pagination: { pageSize: 4, maxPageSize: 8, totalCap: 6 } }
    const plain = build(undefined, undefined, false, defaults)
    const { body } = await list(plain.handlers)
    expect(body.rows).toHaveLength(4)
    expect(body).toMatchObject({ rowCount: 6, rowCountCapped: true })
    expect((await list(plain.handlers, "?page=1&pageSize=8")).body.rows).toHaveLength(8)
    expect((await list(plain.handlers, "?page=1&pageSize=9")).status).toBe(400)
    const own = build({ strategy: "offset", pageSize: 7 }, { totalCap: 3 }, false, defaults)
    expect((await list(own.handlers)).body).toMatchObject({ rowCount: 3, rows: { length: 7 } })
  })

  it("serves 10 rows, and at most 100, when nobody chose", async () => {
    const { handlers } = build(undefined, undefined)
    expect((await list(handlers)).body.rows).toHaveLength(10)
    expect((await list(handlers, "?page=1&pageSize=100")).status).toBe(200)
    expect((await list(handlers, "?page=1&pageSize=101")).status).toBe(400)
  })

  it("applies the application's query limits to a request", async () => {
    const filters = encodeURIComponent(JSON.stringify([{ id: "id", value: ["r00", "r01", "r02"], operator: "inArray" }]))
    expect((await list(build(undefined, undefined, false, { queryLimits: { maxFilterJsonBytes: 10 } }).handlers, `?filters=${filters}`)).status).toBe(400)
    expect((await list(build(undefined, undefined, false, { queryLimits: { maxSortJsonBytes: 5 } }).handlers, `?sorting=${encodeURIComponent('[{"id":"id"}]')}`)).status).toBe(400)
    expect((await list(build(undefined, undefined, false, { queryLimits: { maxCount: 24 } }).handlers)).status).toBe(400)
    expect((await list(build(undefined, undefined, false, { queryLimits: { maxCount: 25 } }).handlers)).status).toBe(200)
  })

  it("lets a raised limit through every step: the parser, the plan check and the repository", async () => {
    const wide = (count: number) => encodeURIComponent(JSON.stringify({ logic: "OR", conditions: Array.from({ length: count }, (_, index) => ({ field: "id", operator: "eq", value: `r${index}` })) }))
    const values = (count: number) => encodeURIComponent(JSON.stringify({ conditions: [{ field: "id", operator: "in", value: Array.from({ length: count }, (_, index) => `r${index}`) }] }))
    let deep: Record<string, unknown> = { field: "id", operator: "eq", value: "r01" }
    for (let level = 0; level < 8; level += 1) deep = { logic: "AND", conditions: [deep, { field: "id", operator: "eq", value: "r01" }] }
    const nested = encodeURIComponent(JSON.stringify(deep))
    const raised = build(undefined, undefined, false, { queryLimits: { maxPredicateNodes: 80, maxPredicateDepth: 9, maxOrBranches: 60, maxInValues: 150 } })
    const standard = build(undefined, undefined)
    for (const query of [wide(60), values(150), nested]) {
      expect((await list(raised.handlers, `?filters=${query}`)).status, query.slice(0, 60)).toBe(200)
      expect((await list(standard.handlers, `?filters=${query}`)).status, query.slice(0, 60)).toBe(400)
    }
    for (const query of [wide(61), values(151)]) expect((await list(raised.handlers, `?filters=${query}`)).status).toBe(400)
    expect(raised.repository.findMany.mock.lastCall![0]).toMatchObject({ budget: { maxPredicateNodes: 80, maxPredicateDepth: 9, maxOrBranches: 60, maxInValues: 150, maxProjectionFields: 50 } })
  })

  it("never narrows the repository's own check below what the framework adds", async () => {
    const lowered = build(undefined, undefined, false, { queryLimits: { maxProjectionFields: 1, maxInValues: 2 } })
    expect((await list(lowered.handlers)).status).toBe(200)
    expect(lowered.repository.findMany.mock.lastCall![0]).not.toHaveProperty("budget")
  })

  it("counts a route by the application's rate limit when the entity has none", async () => {
    const count = vi.fn(async () => ({ count: 2, resetAt: Date.now() + 1000 }))
    const adapterDeps = { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey), resolveClientIp: () => "7.7.7.7", getRateLimitStore: async () => ({ increment: count, incrementAtomically: count }) }
    const defaults = { rateLimit: { list: { max: 1, timeWindow: "1 minute", consistency: "atomic" } } }
    expect((await list(build(undefined, undefined, false, defaults, { adapterDeps }).handlers)).status).toBe(429)
    expect(count).toHaveBeenCalledTimes(1)
    expect((await list(build(undefined, undefined, false, undefined, { adapterDeps }).handlers)).status).toBe(200)
    expect(() => build(undefined, undefined, false, defaults)).toThrow(/route list declares an atomic rate limit.*no rate-limit store.*Fix:/)
  })

  it("refuses defaults that are unknown or out of range, at construction", () => {
    expect(() => build(undefined, undefined, false, { pagination: { maxPageSize: 101 } })).toThrow(/defaults\.pagination\.maxPageSize must be a whole number from 1 to 100/)
    expect(() => build(undefined, undefined, false, { pagnation: {} })).toThrow(/unknown setting "pagnation"/)
  })
})
