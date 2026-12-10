import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { selectReadSource, type ReadSourceSelection } from "@xonava/core/persistence"
import { ReadConsistencyUnprovableError } from "@xonava/core/query"
import type { EntityReadConsistencyConfig } from "@xonava/core/entity"
import { createDetailHandler } from "../detail"
import { createListHandler } from "../list"
import { MODULE_KEY, baseOptions, fakeRepo, memoryCache, persistenceOf, sharedOf, unscopedEntity, widgetEntity, type Row } from "./crudUnitHarness"
import { allowAllAbacBundle, canonicalRequestNormalization, trustedSession } from "../../__tests__/canonicalRequest"
import { hmacSha256 } from "@xonava/core/serialization"
import type { CursorIntegrityPort } from "@xonava/core/query"
import { applyReadSourceHeaders, resolveRequestedReadConsistency } from "../readConsistency"

const row = (): Row => ({ id: "w1", tenantId: "tenant-1", version: 3, name: "n" })
const BOUNDED: EntityReadConsistencyConfig = { list: { allow: ["strong", "bounded-stale"], minLagMs: 1000 }, detail: { allow: ["eventual", "bounded-stale"], minLagMs: 500, fallbackToPrimary: true } }
const primaryReport = { topology: "primary", effective: "strong", fellBackToPrimary: false } as const
const replicaReport = { topology: "replica", effective: "bounded-stale", lagMs: 42.2, fellBackToPrimary: false } as const

type Stubs = { bundle?: Awaited<ReturnType<typeof allowAllAbacBundle>>; readConsistency?: EntityReadConsistencyConfig; result?: Record<string, unknown>; options?: Record<string, unknown>; findMany?: ReturnType<typeof vi.fn> }

function listSetup(stubs: Stubs = {}) {
  const findMany = stubs.findMany ?? vi.fn(async () => stubs.result ?? { rows: [row()], rowCount: 1, page: 1, pageSize: 10, readSource: replicaReport })
  const repo = fakeRepo({ findMany })
  const options = baseOptions({
    entity: unscopedEntity(),
    entityScope: undefined,
    scope: { scope: "platform" },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), MODULE_KEY),
    createPersistence: () => persistenceOf(repo),
    filterableColumns: ["id", "name"],
    sortableColumns: ["id", "name"],
    ...(stubs.readConsistency ? { readConsistency: stubs.readConsistency } : {}),
    ...stubs.options,
  })
  const shared = sharedOf(options, {
    routes: { list: true, detail: false, create: false, update: false, delete: false },
    enforceReadAccess: vi.fn(async () => stubs.bundle),
    buildReadScope: vi.fn(() => ({ filter: undefined, ...(stubs.bundle ? { cacheScopeKey: "scope-k" } : {}) })),
    enforceReadRateLimit: vi.fn(async () => undefined),
    buildReadTags: vi.fn(() => ["tag"]),
    resolveDefaultSort: () => (stubs.options?.pagination ? [{ field: "id", direction: "asc" as const }] : undefined),
  })
  return { handler: createListHandler(shared), findMany, repo }
}
const list = (handler: (request: Request) => Promise<Response>, query = "") => handler(new Request(`https://example.test/widgets${query}`))

function detailSetup(stubs: Stubs & { findOneWhere?: ReturnType<typeof vi.fn> } = {}) {
  const findMany = stubs.findMany ?? vi.fn(async () => stubs.result ?? { rows: [row()], page: 1, pageSize: 1, readSource: replicaReport })
  const repo = fakeRepo({ findMany, findOneWhere: stubs.findOneWhere ?? vi.fn(async () => row()), findById: vi.fn(async () => row()) })
  const options = baseOptions({ createPersistence: () => persistenceOf(repo), ...(stubs.readConsistency ? { readConsistency: stubs.readConsistency } : {}), ...stubs.options })
  const shared = sharedOf(options, {
    routes: { list: false, detail: true, create: false, update: false, delete: false },
    enforceReadAccess: vi.fn(async () => stubs.bundle),
    buildReadScope: vi.fn(() => ({ filter: undefined, ...(stubs.bundle ? { cacheScopeKey: "scope-k" } : {}) })),
    enforceReadRateLimit: vi.fn(async () => undefined),
    buildReadTags: vi.fn(() => ["tag"]),
  })
  return { handler: createDetailHandler(shared), findMany, repo }
}
const detail = (handler: (request: Request, params: Record<string, string>) => Promise<Response>, query = "") => handler(new Request(`https://example.test/widgets/w1${query}`), { id: "w1" })

const route = (over: Partial<{ allow: readonly ("strong" | "session" | "eventual" | "bounded-stale")[]; minLagMs: number; fallbackToPrimary: boolean }> = {}) =>
  ({ allow: ["strong", "session", "eventual", "bounded-stale"] as const, minLagMs: 1000, fallbackToPrimary: false, ...over })
const params = (query: string) => new URLSearchParams(query)

describe("resolveRequestedReadConsistency", () => {
  it("returns nothing when the caller asks for nothing, and the bare class for a class without a bound", () => {
    expect(resolveRequestedReadConsistency(params(""), route())).toBeUndefined()
    for (const name of ["strong", "session", "eventual"] as const) expect(resolveRequestedReadConsistency(params(`consistency=${name}`), route())).toBe(name)
  })

  it("builds a bounded-stale declaration whose fallback is the route's, whatever the caller sends", () => {
    expect(resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=1500"), route())).toEqual({ class: "bounded-stale", maxLagMs: 1500, fallbackToPrimary: false })
    expect(resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=1500"), route({ fallbackToPrimary: true }))).toEqual({ class: "bounded-stale", maxLagMs: 1500, fallbackToPrimary: true })
  })

  it("accepts the floor exactly and refuses one millisecond below it", () => {
    expect(resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=1000"), route())).toMatchObject({ maxLagMs: 1000 })
    expect(() => resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=999"), route())).toThrow(new ValidationError("maxLagMs must be at least 1000 for this route"))
    expect(resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=0"), route({ minLagMs: 0 }))).toMatchObject({ maxLagMs: 0 })
  })

  it("accepts the largest bound and refuses one above it", () => {
    const max = 7 * 24 * 60 * 60 * 1000
    expect(resolveRequestedReadConsistency(params(`consistency=bounded-stale&maxLagMs=${max}`), route())).toMatchObject({ maxLagMs: max })
    expect(() => resolveRequestedReadConsistency(params(`consistency=bounded-stale&maxLagMs=${max + 1}`), route())).toThrow(new ValidationError(`maxLagMs must be at most ${max}`))
  })

  it.each(["-1", "-0", "1.5", "1e3", "0x10", " 5", "5 ", "", "abc", "NaN", "Infinity", "+5", "01", "99999999999", "٣"])("refuses the malformed bound %j", (bound) => {
    expect(() => resolveRequestedReadConsistency(params(`consistency=bounded-stale&maxLagMs=${encodeURIComponent(bound)}`), route())).toThrow(ValidationError)
  })

  it("refuses an unknown class, an empty class, a wrong-case class and transaction", () => {
    for (const bad of ["bogus", "", "STRONG", "bounded_stale", "bounded-stale ", "constructor", "__proto__"]) {
      expect(() => resolveRequestedReadConsistency(params(`consistency=${encodeURIComponent(bad)}`), route())).toThrow(ValidationError)
    }
    expect(() => resolveRequestedReadConsistency(params("consistency=transaction"), route())).toThrow(/not available over HTTP/)
  })

  it("refuses a class the route does not allow, never widening to another", () => {
    const strict = route({ allow: ["strong"] })
    expect(() => resolveRequestedReadConsistency(params("consistency=eventual"), strict)).toThrow(new ValidationError("consistency=eventual is not accepted by this route; it accepts strong"))
    expect(() => resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=5000"), strict)).toThrow(/not accepted by this route/)
    expect(() => resolveRequestedReadConsistency(params("consistency=strong"), route({ allow: [] }))).toThrow(/accepts none/)
  })

  it("keeps bounded-stale opt-in: the default route policy refuses it", () => {
    expect(() => resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=5000"), { allow: ["strong", "session", "eventual"], fallbackToPrimary: false })).toThrow(/not accepted/)
  })

  it("requires the bound with bounded-stale and refuses it with any other class or alone", () => {
    expect(() => resolveRequestedReadConsistency(params("consistency=bounded-stale"), route())).toThrow(new ValidationError("consistency=bounded-stale requires maxLagMs"))
    expect(() => resolveRequestedReadConsistency(params("consistency=strong&maxLagMs=1000"), route())).toThrow(new ValidationError("maxLagMs applies only to consistency=bounded-stale"))
    expect(() => resolveRequestedReadConsistency(params("maxLagMs=1000"), route())).toThrow(new ValidationError("maxLagMs requires consistency=bounded-stale"))
  })

  it("refuses a caller who tries to force the fallback, in any spelling that reaches the parameter", () => {
    for (const query of ["consistency=bounded-stale&maxLagMs=1500&fallbackToPrimary=true", "consistency=bounded-stale&maxLagMs=1500&fallbackToPrimary=false", "fallbackToPrimary=1", "consistency=strong&fallbackToPrimary=", "fallbackToPrimary"]) {
      expect(() => resolveRequestedReadConsistency(params(query), route({ fallbackToPrimary: true }))).toThrow(new ValidationError("fallbackToPrimary is decided by the route and cannot be requested"))
    }
  })

  it("refuses a repeated parameter instead of choosing one", () => {
    expect(() => resolveRequestedReadConsistency(params("consistency=strong&consistency=eventual"), route())).toThrow(/Duplicate query parameter: consistency/)
    expect(() => resolveRequestedReadConsistency(params("consistency=bounded-stale&maxLagMs=2000&maxLagMs=1000"), route())).toThrow(/Duplicate query parameter: maxLagMs/)
  })
})

describe("applyReadSourceHeaders", () => {
  it("reports the source, the rounded-up lag and a fallback, and nothing without a report", () => {
    const replica = applyReadSourceHeaders(new Response(), replicaReport)
    expect([replica.headers.get("x-xonava-read-source"), replica.headers.get("x-xonava-read-lag-ms"), replica.headers.get("x-xonava-read-fallback")]).toEqual(["replica", "43", null])
    const fell = applyReadSourceHeaders(new Response(), { topology: "primary", effective: "bounded-stale", lagMs: 0, fellBackToPrimary: true })
    expect([fell.headers.get("x-xonava-read-source"), fell.headers.get("x-xonava-read-lag-ms"), fell.headers.get("x-xonava-read-fallback")]).toEqual(["primary", "0", "primary"])
    const none = applyReadSourceHeaders(new Response(), undefined)
    expect([...none.headers.keys()].filter((name) => name.startsWith("x-xonava"))).toEqual([])
  })
})

describe("list route", () => {
  it("passes a bounded-stale declaration to the repository and reports the source and lag", async () => {
    const { handler, findMany } = listSetup({ readConsistency: BOUNDED })
    const response = await list(handler, "?consistency=bounded-stale&maxLagMs=2500")
    expect(response.status).toBe(200)
    expect(findMany.mock.calls[0]![0]).toMatchObject({ consistency: { class: "bounded-stale", maxLagMs: 2500, fallbackToPrimary: false } })
    expect(response.headers.get("x-xonava-read-source")).toBe("replica")
    expect(response.headers.get("x-xonava-read-lag-ms")).toBe("43")
    expect(await response.json()).not.toHaveProperty("readSource")
  })

  it("keeps the three original classes working with the default policy, and reports the source", async () => {
    for (const name of ["strong", "session", "eventual"]) {
      const { handler, findMany } = listSetup({ result: { rows: [], rowCount: 0, page: 1, pageSize: 10, readSource: primaryReport } })
      const response = await list(handler, `?consistency=${name}`)
      expect(response.status).toBe(200)
      expect(findMany.mock.calls[0]![0]).toMatchObject({ consistency: name })
      expect(response.headers.get("x-xonava-read-source")).toBe("primary")
      expect(response.headers.get("x-xonava-read-lag-ms")).toBeNull()
    }
  })

  it("sends no consistency and no source header when the caller asked for none", async () => {
    const { handler, findMany } = listSetup({ readConsistency: BOUNDED })
    const response = await list(handler)
    expect(response.status).toBe(200)
    expect(findMany.mock.calls[0]![0]).not.toHaveProperty("consistency")
    expect(response.headers.get("x-xonava-read-source")).toBeNull()
  })

  it.each([
    ["a bound below the floor", "?consistency=bounded-stale&maxLagMs=999"],
    ["a negative bound", "?consistency=bounded-stale&maxLagMs=-1"],
    ["a malformed bound", "?consistency=bounded-stale&maxLagMs=1e3"],
    ["a missing bound", "?consistency=bounded-stale"],
    ["an unknown class", "?consistency=bogus"],
    ["a class the route does not allow", "?consistency=eventual"],
    ["transaction", "?consistency=transaction"],
    ["a forced fallback", "?consistency=bounded-stale&maxLagMs=5000&fallbackToPrimary=true"],
  ])("answers 400 without reading for %s", async (_name, query) => {
    const { handler, findMany } = listSetup({ readConsistency: BOUNDED })
    const response = await list(handler, query)
    expect(response.status).toBe(400)
    expect((await response.json() as { code: string }).code).toBe("VALIDATION_ERROR")
    expect(findMany).not.toHaveBeenCalled()
  })

  it("refuses bounded-stale on a route that never opted in", async () => {
    const { handler, findMany } = listSetup()
    expect((await list(handler, "?consistency=bounded-stale&maxLagMs=60000")).status).toBe(400)
    expect(findMany).not.toHaveBeenCalled()
  })

  it("is not given the consistency of a strict custom query schema, and that schema never sees the parameters", async () => {
    const seen: unknown[] = []
    const strict = { parse: (value: unknown) => { seen.push(value); return value } }
    const { handler, findMany } = listSetup({ readConsistency: BOUNDED, options: { validation: { listQuery: strict } } })
    expect((await list(handler, "?consistency=bounded-stale&maxLagMs=2000")).status).toBe(200)
    expect(JSON.stringify(seen)).not.toContain("maxLagMs")
    expect(findMany.mock.calls[0]![0]).toMatchObject({ consistency: { class: "bounded-stale", maxLagMs: 2000 } })
  })

  it("answers 503 with Retry-After and a stable code when the lag is exceeded or unknown", async () => {
    for (const [reason, code] of [["lag-exceeded", "READ_LAG_EXCEEDED"], ["lag-unknown", "READ_LAG_UNKNOWN"]] as const) {
      const findMany = vi.fn(async () => { throw new ReadConsistencyUnprovableError("bounded-stale", reason) })
      const { handler } = listSetup({ readConsistency: BOUNDED, findMany })
      const response = await list(handler, "?consistency=bounded-stale&maxLagMs=1000")
      expect(response.status).toBe(503)
      expect(response.headers.get("retry-after")).toBe("1")
      expect(await response.json()).toMatchObject({ code })
      expect(response.headers.get("x-xonava-read-source")).toBeNull()
    }
  })

  it("keeps a source the deployment cannot prove a 500, not a retryable 503", async () => {
    const findMany = vi.fn(async () => { throw new ReadConsistencyUnprovableError("bounded-stale", "source-not-proven") })
    const { handler } = listSetup({ readConsistency: BOUNDED, findMany })
    const response = await list(handler, "?consistency=bounded-stale&maxLagMs=1000")
    expect(response.status).toBe(500)
    expect(response.headers.get("retry-after")).toBeNull()
  })

  it("never serves a read that declared a class from the cache, nor stores it", async () => {
    const cache = memoryCache()
    const { handler, findMany } = listSetup({ bundle: await allowAllAbacBundle(MODULE_KEY), options: { cache: { enabled: true, tag: "w", keyPrefix: "w" }, getCacheAdapter: async () => cache.adapter } })
    const plain = await list(handler)
    expect(plain.status).toBe(200)
    expect(findMany).toHaveBeenCalledTimes(1)
    await list(handler)
    expect(findMany).toHaveBeenCalledTimes(1)
    const declared = await list(handler, "?consistency=strong")
    expect(findMany).toHaveBeenCalledTimes(2)
    expect(declared.headers.get("x-xonava-read-source")).toBe("replica")
  })
})

describe("list route cursors", () => {
  const key = new TextEncoder().encode("read-consistency-cursor")
  const integrity: CursorIntegrityPort = {
    sign: async (payload) => hmacSha256(key, payload),
    verify: async (payload, signature) => { const expected = hmacSha256(key, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
  }
  const setup = () => listSetup({
    readConsistency: BOUNDED,
    options: { pagination: { strategy: "cursor", integrity, uniqueFields: ["id"] } },
    result: { rows: [row()], page: 1, pageSize: 10, pageInfo: { kind: "cursor", hasNextPage: true, hasPreviousPage: false }, readSource: replicaReport },
  })

  it("is bound to the class, so the bound may change between pages but the class may not", async () => {
    const { handler } = setup()
    const first = await list(handler, "?consistency=bounded-stale&maxLagMs=2000&limit=1")
    expect(first.status).toBe(200)
    const cursor = ((await first.json()) as { pageInfo: { endCursor: string } }).pageInfo.endCursor
    const next = (extra: string) => list(handler, `?cursor=${encodeURIComponent(cursor)}&limit=1&${extra}`)
    expect((await next("consistency=bounded-stale&maxLagMs=9000")).status).toBe(200)
    expect((await next("consistency=strong")).status).toBe(400)
    expect((await next("consistency=bounded-stale&maxLagMs=2000")).status).toBe(200)
    expect((await list(handler, `?cursor=${encodeURIComponent(cursor)}&limit=1`)).status).toBe(400)
  })
})

describe("detail route", () => {
  it("reads through findMany with the declaration when a class is requested, and reports the source", async () => {
    const { handler, findMany, repo } = detailSetup({ readConsistency: BOUNDED })
    const response = await detail(handler, "?consistency=bounded-stale&maxLagMs=700")
    expect(response.status).toBe(200)
    expect(findMany.mock.calls[0]![0]).toMatchObject({ consistency: { class: "bounded-stale", maxLagMs: 700, fallbackToPrimary: true }, pagination: { kind: "offset", page: 1, pageSize: 1 } })
    expect(repo.findOneWhere).not.toHaveBeenCalled()
    expect(response.headers.get("x-xonava-read-source")).toBe("replica")
    expect(await response.json()).toMatchObject({ id: "w1" })
  })

  it("answers 404 when the declared read finds no row, without a source header", async () => {
    const { handler } = detailSetup({ readConsistency: BOUNDED, result: { rows: [], page: 1, pageSize: 1, readSource: replicaReport } })
    const response = await detail(handler, "?consistency=eventual")
    expect(response.status).toBe(404)
    expect(response.headers.get("x-xonava-read-source")).toBeNull()
  })

  it("reads as before when no class is requested", async () => {
    const { handler, findMany, repo } = detailSetup({ readConsistency: BOUNDED })
    const response = await detail(handler)
    expect(response.status).toBe(200)
    expect(findMany).not.toHaveBeenCalled()
    expect(repo.findOneWhere ?? repo.findById).toBeDefined()
    expect(response.headers.get("x-xonava-read-source")).toBeNull()
  })

  it.each([
    ["a bound below the route floor", "?consistency=bounded-stale&maxLagMs=499"],
    ["a class the route does not allow", "?consistency=strong"],
    ["transaction", "?consistency=transaction"],
    ["a forced fallback", "?consistency=bounded-stale&maxLagMs=900&fallbackToPrimary=true"],
    ["a repeated class", "?consistency=eventual&consistency=eventual"],
  ])("answers 400 for %s", async (_name, query) => {
    const { handler, findMany } = detailSetup({ readConsistency: BOUNDED })
    expect((await detail(handler, query)).status).toBe(400)
    expect(findMany).not.toHaveBeenCalled()
  })

  it("accepts the three original classes by default", async () => {
    for (const name of ["strong", "session", "eventual"]) {
      const { handler } = detailSetup()
      expect((await detail(handler, `?consistency=${name}`)).status).toBe(200)
    }
  })

  it("answers 503 when the lag cannot be proven", async () => {
    const findMany = vi.fn(async () => { throw new ReadConsistencyUnprovableError("bounded-stale", "lag-exceeded") })
    const { handler } = detailSetup({ readConsistency: BOUNDED, findMany })
    const response = await detail(handler, "?consistency=bounded-stale&maxLagMs=600")
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("1")
  })

  it("never serves a declared read from the cache", async () => {
    const cache = memoryCache()
    const { handler, findMany, repo } = detailSetup({ bundle: await allowAllAbacBundle(MODULE_KEY), options: { cache: { enabled: true, tag: "w", keyPrefix: "w" }, getCacheAdapter: async () => cache.adapter } })
    await detail(handler)
    await detail(handler)
    expect(repo.findOneWhere).toHaveBeenCalledTimes(1)
    await detail(handler, "?consistency=strong")
    await detail(handler, "?consistency=strong")
    expect(findMany).toHaveBeenCalledTimes(2)
  })
})

describe("routed reads", () => {
  const candidates = (lag: { kind: "lag"; lagMs: number; observedAtMs: number } | { kind: "unknown" }) => [
    { source: "replica-a", capabilities: { readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false } as never, lag: { readLag: async () => lag } },
    { source: "primary", capabilities: { readConsistency: ["strong", "session", "eventual", "bounded-stale"], topology: "primary", writable: true, localTransactions: false } as never },
  ]
  const route = async (declaration: unknown, lag: Parameters<typeof candidates>[0]) => {
    const selection = await selectReadSource({ declaration: declaration as never, candidates: candidates(lag) })
    const repo = fakeRepo({ findMany: vi.fn(async () => ({ rows: [row()], rowCount: 1, page: 1, pageSize: 10 })) })
    return { selection, persistence: persistenceOf(repo), repo }
  }

  it("serves from the routed source and reports the selection, not the repository", async () => {
    const seen: unknown[] = []
    const { handler } = listSetup({
      readConsistency: BOUNDED,
      options: { resolveReadPersistence: async ({ declaration }: { declaration: unknown }) => { seen.push(declaration); const r = await route(declaration, { kind: "lag", lagMs: 100, observedAtMs: Date.now() }); return { persistence: r.persistence, selection: r.selection } } },
    })
    const response = await list(handler, "?consistency=bounded-stale&maxLagMs=2000")
    expect(response.status).toBe(200)
    expect(seen).toEqual([{ class: "bounded-stale", maxLagMs: 2000, fallbackToPrimary: false }])
    expect(response.headers.get("x-xonava-read-source")).toBe("replica")
    expect(Number(response.headers.get("x-xonava-read-lag-ms"))).toBeGreaterThanOrEqual(100)
  })

  it("falls back to the primary only because the route allows it, and says so", async () => {
    const options = { resolveReadPersistence: async ({ declaration }: { declaration: unknown }) => { const r = await route(declaration, { kind: "lag", lagMs: 90_000, observedAtMs: Date.now() }); return { persistence: r.persistence, selection: r.selection } } }
    const allowed = detailSetup({ readConsistency: BOUNDED, options })
    const ok = await detail(allowed.handler, "?consistency=bounded-stale&maxLagMs=600")
    expect(ok.status).toBe(200)
    expect([ok.headers.get("x-xonava-read-source"), ok.headers.get("x-xonava-read-fallback")]).toEqual(["primary", "primary"])
    const refused = listSetup({ readConsistency: BOUNDED, options })
    const response = await list(refused.handler, "?consistency=bounded-stale&maxLagMs=2000")
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "READ_LAG_EXCEEDED" })
  })

  it("answers 503 READ_LAG_UNKNOWN when no replica reports a lag and the route has no fallback", async () => {
    const { handler } = listSetup({
      readConsistency: BOUNDED,
      options: { resolveReadPersistence: async ({ declaration }: { declaration: unknown }) => { const r = await route(declaration, { kind: "unknown" }); return { persistence: r.persistence, selection: r.selection } } },
    })
    const response = await list(handler, "?consistency=bounded-stale&maxLagMs=2000")
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "READ_LAG_UNKNOWN" })
  })

  it("refuses a selection core did not issue: a literal, a spread copy, a JSON round trip and a cast", async () => {
    const real: ReadSourceSelection = (await route({ class: "bounded-stale", maxLagMs: 2000 }, { kind: "lag", lagMs: 1, observedAtMs: Date.now() })).selection
    const forged: unknown[] = [
      { source: "primary", requested: "strong", effective: "strong", topology: "primary", promoted: false, fellBackToPrimary: false, selectedAtMs: 0 },
      { ...real },
      JSON.parse(JSON.stringify(real)),
      Object.create(real),
      structuredClone({ ...real }),
    ]
    for (const selection of forged) {
      const { handler, findMany } = listSetup({
        readConsistency: BOUNDED,
        options: { resolveReadPersistence: async () => ({ persistence: persistenceOf(fakeRepo()), selection }) },
      })
      const response = await list(handler, "?consistency=bounded-stale&maxLagMs=2000")
      expect(response.status).toBe(500)
      expect(response.headers.get("x-xonava-read-source")).toBeNull()
      expect(findMany).not.toHaveBeenCalled()
    }
  })

  it("only routes a read that declared a class", async () => {
    const resolveReadPersistence = vi.fn()
    const { handler } = listSetup({ readConsistency: BOUNDED, options: { resolveReadPersistence } })
    expect((await list(handler)).status).toBe(200)
    expect(resolveReadPersistence).not.toHaveBeenCalled()
  })

  it("does not read when the router refuses", async () => {
    const { handler, findMany } = listSetup({
      readConsistency: BOUNDED,
      options: { resolveReadPersistence: async () => { throw new ConfigurationError("no source") } },
    })
    expect((await list(handler, "?consistency=bounded-stale&maxLagMs=2000")).status).toBe(500)
    expect(findMany).not.toHaveBeenCalled()
  })
})

void widgetEntity
