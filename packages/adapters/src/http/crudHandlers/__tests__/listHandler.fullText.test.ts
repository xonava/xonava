import { beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError, Predicate, markTrustedPredicate } from "@xonava/core/domain"
import type { SearchPort, SearchRequest } from "@xonava/core/query"
import { createListHandler } from "../list"
import { MODULE_KEY, baseOptions, fakeRepo, persistenceOf, sharedOf, unscopedEntity } from "./crudUnitHarness"
import { allowAllAbacBundle, canonicalRequestNormalization, trustedSession } from "../../__tests__/canonicalRequest"

const spy = vi.hoisted(() => ({ denials: undefined as undefined | { filter: string[]; search: string[]; sort: string[] } }))
vi.mock("@xonava/core/domain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xonava/core/domain")>()
  return { ...actual, resolveFieldQueryDenials: (args: Parameters<typeof actual.resolveFieldQueryDenials>[0]) => spy.denials ?? actual.resolveFieldQueryDenials(args) }
})
beforeEach(() => { spy.denials = undefined })

const search = (text: string) => JSON.stringify({ search: text })
const port = (hits: string[], overrides: Partial<SearchPort["capability"]> = {}) => {
  const calls: SearchRequest[] = []
  const bound: SearchPort = {
    capability: { portKey: "p", searchableFields: new Set(["name", "deletedAt"]), filterableFields: new Set(), sortableFields: new Set(), consistency: ["strong"], maxQueryBytes: 4096, maxResults: 50, ...overrides },
    async search(request) { calls.push(request); return { hits: hits.map((id) => ({ id, score: 1, fields: {} })), consistency: request.consistency } },
  }
  return { bound, calls }
}

function setup(bound: SearchPort | undefined, extra: Record<string, unknown> = {}, readFilter?: ReturnType<typeof Predicate.eq>, bundle?: Awaited<ReturnType<typeof allowAllAbacBundle>>) {
  const repo = fakeRepo({ findMany: vi.fn(async () => ({ rows: [], rowCount: 0, page: 1, pageSize: 10 })), countUpTo: vi.fn(async () => 0) })
  const options = baseOptions({
    entity: unscopedEntity(), entityScope: undefined, scope: { scope: "platform" },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), MODULE_KEY),
    createPersistence: () => persistenceOf(repo),
    filterableColumns: ["id", "name"], searchableColumns: ["name", "deletedAt"], sortableColumns: ["id"],
    searchStrategy: { kind: "fullText", portKey: "p" },
    ...(bound ? { searchPort: bound } : {}),
    ...extra,
  })
  const shared = sharedOf(options, {
    routes: { list: true, detail: false, create: false, update: false, delete: false },
    enforceReadAccess: vi.fn(async () => bundle),
    buildReadScope: vi.fn(() => ({ filter: readFilter })),
    enforceReadRateLimit: vi.fn(async () => undefined),
    buildReadTags: vi.fn(() => ["t"]),
    resolveDefaultSort: () => undefined,
  })
  return { shared, repo, make: () => createListHandler(shared) }
}
const get = (handler: (request: Request) => Promise<Response>, filters: string) => handler(new Request(`https://example.test/widgets?${new URLSearchParams({ filters })}`))

describe("list with a fullText search strategy", () => {
  it("reads only the rows the port matched, still under the mandatory read scope", async () => {
    const { bound, calls } = port(["r1", "r2"])
    const scope = Predicate.eq("name", "readable")
    const { make, repo } = setup(bound, {}, scope)
    expect((await get(make(), search("acme"))).status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ text: "acme", fields: ["name", "deletedAt"], limit: 50, consistency: "strong" })
    expect(repo.findMany.mock.calls[0]![0].filter).toEqual(Predicate.and(scope, Predicate.in("id", ["r1", "r2"])))
  })

  it("matches nothing, not everything, when the port finds nothing", async () => {
    const { bound } = port([])
    const { make, repo } = setup(bound)
    await get(make(), search("zzz"))
    expect(repo.findMany.mock.calls[0]![0].filter).toEqual(Predicate.alwaysFalse())
  })

  it("never offers a column the caller is denied search on to the port", async () => {
    const { bound, calls } = port(["r1"])
    spy.denials = { filter: [], search: ["deletedAt"], sort: [] }
    const { make } = setup(bound, {}, undefined, await allowAllAbacBundle(MODULE_KEY))
    await get(make(), search("acme"))
    expect(calls[0]!.fields).toEqual(["name"])
  })

  it("refuses too short a term and a request without search text before asking the port", async () => {
    const { bound, calls } = port(["r1"])
    const { make } = setup(bound)
    expect((await get(make(), search("a"))).status).toBe(400)
    expect(calls).toHaveLength(0)
    await get(make(), JSON.stringify({ conditions: [{ field: "name", operator: "eq", value: "x" }] }))
    expect(calls).toHaveLength(0)
  })

  it("does not trust the port: more hits than its limit, or a field it was not asked for, is a server fault", async () => {
    const lying: SearchPort = { ...port([]).bound, async search(request) { return { hits: [{ id: "a", score: 1, fields: {} }, { id: "b", score: 1, fields: {} }], consistency: request.consistency } } }
    const small = { ...lying, capability: { ...lying.capability, maxResults: 1 } }
    const { make } = setup(small)
    expect((await get(make(), search("acme"))).status).toBe(500)
  })

  it("fails at startup, not on a request, when the port is missing, mismatched or larger than a plan allows", () => {
    expect(() => setup(undefined).make()).toThrow(ConfigurationError)
    expect(() => setup(port([], { portKey: "other" }).bound).make()).toThrow("no SearchPort")
    expect(() => setup(port([], { maxResults: 101 }).bound).make()).toThrow("allows 100 values")
  })

  it("keeps the trusted structural scope out of the caller's plan budget", async () => {
    const { bound } = port(["r1"])
    const { make, repo } = setup(bound, { entityScope: { kind: "platform", scopeFilter: Predicate.eq("name", "s") } })
    await get(make(), search("acme"))
    expect(repo.findMany.mock.calls[0]![0].filter).toEqual(Predicate.and(markTrustedPredicate(Predicate.eq("name", "s")), Predicate.in("id", ["r1"])))
  })
})
