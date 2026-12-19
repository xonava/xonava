import { describe, expect, it, vi } from "vitest"
import { Predicate } from "@xonava/core/domain"
import { createListHandler } from "../list"
import { allowAllAbacBundle } from "../../__tests__/canonicalRequest"
import { MODULE_KEY, baseOptions, fakeRepo, memoryCache, persistenceOf, sharedOf, unscopedEntity, type Row } from "./crudUnitHarness"
import { canonicalRequestNormalization, trustedSession } from "../../__tests__/canonicalRequest"

/** An in-memory table of `size` rows behind the repository contract this feature adds: countUpTo, includeTotal and probeNextPage. */
function table(size: number) {
  const rows: Row[] = Array.from({ length: size }, (_, index) => ({ id: `r${String(index).padStart(5, "0")}`, tenantId: "t", version: 1, name: `n${index}` }))
  const events: string[] = []
  const repo = fakeRepo({
    countUpTo: vi.fn(async (_filter: unknown, limit: number) => { events.push(`count:${limit}`); return Math.min(rows.length, limit) }),
    findMany: vi.fn(async (plan: { pagination: { page: number; pageSize: number; includeTotal?: boolean; probeNextPage?: boolean } }) => {
      const { page, pageSize, includeTotal, probeNextPage } = plan.pagination
      events.push(`page:${probeNextPage ? "probe" : includeTotal ? "total" : "plain"}`)
      const start = (page - 1) * pageSize
      return {
        rows: rows.slice(start, start + pageSize),
        ...(includeTotal ? { rowCount: rows.length } : {}),
        page, pageSize,
        ...(probeNextPage ? { pageInfo: { kind: "offset", page, pageSize, hasNextPage: rows.length > start + pageSize, hasPreviousPage: page > 1 } } : {}),
      }
    }),
  })
  return { repo, events }
}

function listHandler(size: number, pagination?: Record<string, unknown>, extra: Record<string, unknown> = {}, cache?: ReturnType<typeof memoryCache>, bundle?: Awaited<ReturnType<typeof allowAllAbacBundle>>) {
  const { repo, events } = table(size)
  const options = baseOptions({
    entity: unscopedEntity(),
    entityScope: undefined,
    scope: { scope: "platform" },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), MODULE_KEY),
    createPersistence: () => persistenceOf(repo),
    filterableColumns: ["id", "name"], searchableColumns: ["name"], sortableColumns: ["id", "name"],
    ...(pagination ? { pagination: { strategy: "offset", ...pagination } } : {}),
    ...(cache ? { cache: { enabled: true, tag: "widgets", keyPrefix: "widgets" }, getCacheAdapter: async () => cache.adapter } : {}),
    ...extra,
  })
  const shared = sharedOf(options, {
    routes: { list: true, detail: false, create: false, update: false, delete: false },
    enforceReadAccess: vi.fn(async () => bundle),
    buildReadScope: vi.fn(() => ({ filter: undefined, ...(bundle ? { cacheScopeKey: "scope-k" } : {}) })),
    enforceReadRateLimit: vi.fn(async () => undefined),
    buildReadTags: vi.fn(() => ["tag-a"]),
    resolveDefaultSort: () => [{ field: "id", direction: "asc" as const }],
  })
  const handler = createListHandler(shared)
  const get = async (query = "") => {
    const response = await handler(new Request(`https://example.test/widgets${query}`))
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  return { get, repo, events }
}

describe("a bounded total (the default)", () => {
  it("counts through the bounded probe with one row past the cap, and never asks the repository for a COUNT", async () => {
    const { get, repo, events } = listHandler(5, { totalCap: 100 })
    const { body } = await get()
    expect(body.rowCount).toBe(5)
    expect(body.rowCountCapped).toBe(false)
    expect(repo.countUpTo).toHaveBeenCalledWith(undefined, 101, expect.anything())
    expect(events.sort()).toEqual(["count:101", "page:plain"])
    expect(repo.findMany.mock.calls[0]![0].pagination).toEqual({ kind: "offset", page: 1, pageSize: 10 })
  })

  it("reports the cap and capped: true only when more rows match than the cap, at cap - 1, cap and cap + 1", async () => {
    for (const [size, rowCount, capped] of [[9, 9, false], [10, 10, false], [11, 10, true], [500, 10, true], [0, 0, false]] as const) {
      const { body } = await listHandler(size, { totalCap: 10 }).get()
      expect({ size, rowCount: body.rowCount, capped: body.rowCountCapped }).toEqual({ size, rowCount, capped })
    }
  })

  it("applies the default cap of 10 000 rows", async () => {
    const { get, repo } = listHandler(3)
    await get()
    expect(repo.countUpTo).toHaveBeenCalledWith(undefined, 10_001, expect.anything())
  })

  it("runs the count and the page query side by side", async () => {
    const { get, repo, events } = listHandler(30, { totalCap: 100 })
    const order: string[] = []
    let releaseCount!: () => void
    repo.countUpTo!.mockImplementation(() => new Promise<number>((resolve) => { order.push("count started"); releaseCount = () => resolve(30) }))
    const original = repo.findMany.getMockImplementation() as (plan: never) => Promise<unknown>
    repo.findMany.mockImplementation(async (plan: never) => { order.push("page started"); releaseCount(); return original(plan) })
    const { body } = await get()
    expect(order).toEqual(["count started", "page started"])
    expect(body.rowCount).toBe(30)
    expect(events).toContain("page:plain")
  })
})

describe("an exact total", () => {
  it("lets the repository count with the page when nothing guards the size", async () => {
    const { get, repo, events } = listHandler(25, { total: "exact" })
    const { body } = await get("?page=2&pageSize=10")
    expect(body).toMatchObject({ rowCount: 25, page: 2, pageSize: 10 })
    expect(body).not.toHaveProperty("rowCountCapped")
    expect(repo.countUpTo).not.toHaveBeenCalled()
    expect(repo.findMany.mock.calls[0]![0].pagination).toEqual({ kind: "offset", page: 2, pageSize: 10, includeTotal: true })
    expect(events).toEqual(["page:total"])
  })

  it("takes its total from the maxCount probe when one runs, so a list counts once", async () => {
    const { get, repo } = listHandler(25, { total: "exact" }, { queryLimits: { maxCount: 100 } })
    const { body } = await get()
    expect(body.rowCount).toBe(25)
    expect(repo.countUpTo).toHaveBeenCalledTimes(1)
    expect(repo.countUpTo).toHaveBeenCalledWith(undefined, 101, expect.anything())
    expect(repo.findMany.mock.calls[0]![0].pagination).toEqual({ kind: "offset", page: 1, pageSize: 10 })
  })
})

describe("total: none", () => {
  it("runs no count, reads the next-page probe and omits the total", async () => {
    const { get, repo, events } = listHandler(25, { total: "none" })
    const first = await get("?pageSize=10")
    expect(first.body).not.toHaveProperty("rowCount")
    expect(first.body).not.toHaveProperty("rowCountCapped")
    expect(first.body.pageInfo).toEqual({ kind: "offset", hasNextPage: true, hasPreviousPage: false })
    expect(repo.countUpTo).not.toHaveBeenCalled()
    expect(events).toEqual(["page:probe"])
    expect(repo.findMany.mock.calls[0]![0].pagination).toEqual({ kind: "offset", page: 1, pageSize: 10, probeNextPage: true })
  })

  it("answers hasNextPage correctly on the next-to-last page, the last page and past the end", async () => {
    const { get } = listHandler(25, { total: "none" })
    expect((await get("?page=2&pageSize=10")).body.pageInfo).toEqual({ kind: "offset", hasNextPage: true, hasPreviousPage: true })
    expect((await get("?page=3&pageSize=10")).body.pageInfo).toEqual({ kind: "offset", hasNextPage: false, hasPreviousPage: true })
    expect((await get("?page=3&pageSize=10")).body.rows).toHaveLength(5)
    expect((await get("?page=4&pageSize=10")).body.pageInfo).toEqual({ kind: "offset", hasNextPage: false, hasPreviousPage: true })
  })

  it("still probes for maxCount, once, because that guard bounds the size of the result", async () => {
    const { get, repo } = listHandler(25, { total: "none" }, { queryLimits: { maxCount: 100 } })
    const { body } = await get()
    expect(repo.countUpTo).toHaveBeenCalledTimes(1)
    expect(body).not.toHaveProperty("rowCount")
    expect(body.pageInfo).toMatchObject({ hasNextPage: true })
  })
})

describe("?total= on a request", () => {
  it("lowers the cost of the page and never raises it above the route's setting", async () => {
    const exact = listHandler(25, { total: "exact" })
    expect((await exact.get("?total=none")).body).not.toHaveProperty("rowCount")
    expect((await exact.get("?total=bounded")).body).toMatchObject({ rowCount: 25, rowCountCapped: false })
    expect((await exact.get("?total=exact")).body).not.toHaveProperty("rowCountCapped")
    const bounded = listHandler(25, { total: "bounded", totalCap: 10 })
    expect((await bounded.get("?total=exact")).body).toMatchObject({ rowCount: 10, rowCountCapped: true })
    const none = listHandler(25, { total: "none" })
    for (const asked of ["exact", "bounded"]) expect((await none.get(`?total=${asked}`)).body).not.toHaveProperty("rowCount")
    expect(none.repo.countUpTo).not.toHaveBeenCalled()
  })

  it("is refused when unknown, and when sent twice", async () => {
    const { get, repo } = listHandler(5)
    for (const query of ["?total=all", "?total=", "?total=NONE", "?total=none&total=exact"]) expect((await get(query)).status, query).toBe(400)
    expect(repo.findMany).not.toHaveBeenCalled()
  })

  it("does not reach a strict list-query schema", async () => {
    const parse = vi.fn((value: unknown) => value)
    const { get } = listHandler(5, undefined, { validation: { listQuery: { parse } } })
    expect((await get("?total=none")).status).toBe(200)
    expect(parse.mock.calls.every(([value]) => !Object.hasOwn(value as object, "total"))).toBe(true)
  })

  it("is a no-op on a cursor route, which never reports a total", async () => {
    const { get, repo } = listHandler(5, undefined, { pagination: { strategy: "cursor", integrity: { sign: async () => new Uint8Array(32), verify: async () => true }, uniqueFields: ["id"] } }, undefined)
    const { status, body } = await get("?total=exact")
    expect(status).toBe(200)
    expect(body).not.toHaveProperty("rowCount")
    expect(body).not.toHaveProperty("rowCountCapped")
    expect(repo.countUpTo).not.toHaveBeenCalled()
  })
})

describe("maxOffset", () => {
  it("refuses a page deeper than 10 000 rows by default and accepts the boundary", async () => {
    const { get, repo } = listHandler(5)
    expect((await get("?page=101&pageSize=100")).status).toBe(200)
    expect((await get("?page=102&pageSize=100")).status).toBe(400)
    expect(repo.findMany).toHaveBeenCalledTimes(1)
  })

  it("takes the declared depth and the tighter of it and queryLimits.maxOffset", async () => {
    expect((await listHandler(5, { maxOffset: 10 }).get("?page=3&pageSize=10")).status).toBe(400)
    expect((await listHandler(5, { maxOffset: 10 }).get("?page=2&pageSize=10")).status).toBe(200)
    expect((await listHandler(5, { maxOffset: 50 }, { queryLimits: { maxOffset: 10 } }).get("?page=3&pageSize=10")).status).toBe(400)
    expect((await listHandler(5, undefined, { queryLimits: { maxOffset: 50_000 } }).get("?page=200&pageSize=100")).status).toBe(200)
  })
})

describe("a list that cannot count within a bound", () => {
  it("is refused with a Fix rather than counting every row", async () => {
    const { get, repo } = listHandler(5)
    delete (repo as { countUpTo?: unknown }).countUpTo
    expect((await get()).status).toBe(500)
    expect(repo.findMany).not.toHaveBeenCalled()
  })

  it("needs no countUpTo for none or for an exact total without maxCount", async () => {
    for (const total of ["none", "exact"]) {
      const { get, repo } = listHandler(5, { total })
      delete (repo as { countUpTo?: unknown }).countUpTo
      expect((await get()).status, total).toBe(200)
    }
  })
})

describe("the list cache", () => {
  it("keeps pages of different totals apart, so a cached page never answers in another shape", async () => {
    const cache = memoryCache()
    const { get, repo } = listHandler(25, { total: "exact" }, {}, cache, await allowAllAbacBundle(MODULE_KEY))
    const exact = await get()
    const none = await get("?total=none")
    expect(exact.body).toHaveProperty("rowCount", 25)
    expect(none.body).not.toHaveProperty("rowCount")
    expect(none.body.pageInfo).toMatchObject({ kind: "offset" })
    expect(repo.findMany).toHaveBeenCalledTimes(2)
    // The same request again is served from the cache.
    expect((await get("?total=none")).body.pageInfo).toMatchObject({ kind: "offset" })
    expect(repo.findMany).toHaveBeenCalledTimes(2)
  })
})

describe("a read scope", () => {
  it("counts under the caller's filter and read scope", async () => {
    const { repo } = table(3)
    const filter = Predicate.eq("name", "n1")
    const options = baseOptions({
      entity: unscopedEntity(), entityScope: undefined, scope: { scope: "platform" },
      requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), MODULE_KEY),
      createPersistence: () => persistenceOf(repo), filterableColumns: ["name"], sortableColumns: ["id"],
    })
    const handler = createListHandler(sharedOf(options, {
      routes: { list: true, detail: false, create: false, update: false, delete: false },
      enforceReadAccess: vi.fn(async () => undefined), buildReadScope: vi.fn(() => ({ filter })), enforceReadRateLimit: vi.fn(async () => undefined),
      buildReadTags: vi.fn(() => []), resolveDefaultSort: () => undefined,
    }))
    await handler(new Request("https://example.test/widgets"))
    expect(repo.countUpTo).toHaveBeenCalledWith(filter, 10_001, expect.anything())
  })
})

describe("the three totals agree", () => {
  it("none, bounded and exact describe the same pages: hasNextPage is exactly page * pageSize < exact total, and bounded is exact capped", async () => {
    const CAP = 12
    for (const size of [0, 1, 2, 9, 12, 13, 24, 25, 40]) {
      const exact = listHandler(size, { total: "exact" })
      const bounded = listHandler(size, { total: "bounded", totalCap: CAP })
      const none = listHandler(size, { total: "none" })
      for (const pageSize of [1, 3, 7, 10, 25]) {
        for (let page = 1; page <= Math.ceil(size / pageSize) + 1; page++) {
          const query = `?page=${page}&pageSize=${pageSize}`
          const e = (await exact.get(query)).body
          const b = (await bounded.get(query)).body
          const n = (await none.get(query)).body
          const label = `${size} rows, page ${page} of ${pageSize}`
          expect(n.rows, label).toEqual(e.rows)
          expect(b.rows, label).toEqual(e.rows)
          expect(n.pageInfo.hasNextPage, label).toBe(page * pageSize < e.rowCount)
          expect(n.pageInfo.hasPreviousPage, label).toBe(page > 1)
          expect(b.rowCount, label).toBe(Math.min(e.rowCount, CAP))
          expect(b.rowCountCapped, label).toBe(e.rowCount > CAP)
        }
      }
    }
  })
})
