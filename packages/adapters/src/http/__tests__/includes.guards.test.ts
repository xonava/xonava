import { beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { harness, json, entities, type Row } from "./includeFixture"
import { buildCrudIncludeConfig, CrudIncludeReader, attachRequestedIncludes, type CrudIncludeConfig } from "../crudHandlers/includes"

// The wrappers only record what the production code passes on; they delegate to the real functions.
const seen = vi.hoisted(() => ({
  guard: [] as Array<{ options: Record<string, unknown> }>,
  attach: [] as Array<Record<string, unknown> | undefined>,
  prepare: [] as Array<{ config: CrudIncludeConfig; request: Request; context: any; persistence: any }>,
}))
vi.mock("@xonava/core/operation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xonava/core/operation")>()
  return { ...actual, guardPersistenceIo: (persistence: never, options: Record<string, unknown>) => { seen.guard.push({ options }); return actual.guardPersistenceIo(persistence, options as never) } }
})
vi.mock("@xonava/core/entity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xonava/core/entity")>()
  return {
    ...actual,
    prepareIncludes: async (args: Parameters<typeof actual.prepareIncludes>[0]) => {
      const prepared = await actual.prepareIncludes(args)
      return { ...prepared, attach: (rows: never, options?: Record<string, unknown>) => { seen.attach.push(options); return prepared.attach(rows, options as never) } }
    },
  }
})
vi.mock("../crudHandlers/includes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../crudHandlers/includes")>()
  return { ...actual, prepareRequestedIncludes: (args: Parameters<typeof actual.prepareRequestedIncludes>[0]) => { seen.prepare.push(args as never); return actual.prepareRequestedIncludes(args) } }
})

beforeEach(() => { seen.guard.length = 0; seen.attach.length = 0; seen.prepare.length = 0 })

/** Runs one real include request and returns what its reader was built with (config, request, context, persistence). */
async function capture(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  const response = await h.handlers.user.detail(h.get("/users/u1?include=org"), { id: "u1" })
  expect(response.status).toBe(200)
  const args = seen.prepare.at(-1)!
  return { h, ...args }
}
const readRequest = (target: unknown, extra: Record<string, unknown> = {}) => ({ node: { target, targetKey: "id", path: "org", kind: "many-to-one", localKey: "orgId", children: [] }, keys: ["o1", "o2"], page: 1, pageSize: 10, ...extra }) as never
const anonymous = { id: "anonymous", kind: "anonymous", authentication: { kind: "anonymous" } }
const asAnonymous = (context: any) => ({ ...context, identity: { actor: anonymous, subject: anonymous } })

describe("buildCrudIncludeConfig", () => {
  const optionsFor = () => vi.fn((target: unknown) => ({ target }) as never)
  const noSink = {}

  it("returns nothing for an entity without include allowlists, even when its own relations lead somewhere", () => {
    const graph = entities()
    expect(buildCrudIncludeConfig(graph.organization, noSink, optionsFor())).toBeUndefined()
    expect(buildCrudIncludeConfig(graph.post, noSink, optionsFor())).toBeUndefined()
  })

  it("builds from a single route's allowlist, reading only that route's targets", () => {
    const graph = entities({ userIncludes: { detail: ["org"], list: [] } })
    const build = optionsFor()
    const config = buildCrudIncludeConfig(graph.user, noSink, build)!
    expect([...config.targets.keys()]).toEqual([graph.organization])
    expect(config.root).toBe(graph.user)
    const listOnly = buildCrudIncludeConfig(entities({ userIncludes: { list: ["posts"], detail: [] } }).user, noSink, optionsFor())!
    expect([...listOnly.targets.keys()].map((target) => target.entity.name)).toEqual(["post"])
  })

  it("derives the options of each distinct target once, however many paths and routes read it", () => {
    const graph = entities()
    const build = optionsFor()
    const config = buildCrudIncludeConfig(graph.user, noSink, build)!
    expect(config.targets.size).toBe(3)
    expect(build).toHaveBeenCalledTimes(3)
    expect(new Set(build.mock.calls.map(([target]) => (target as { entity: { name: string } }).entity.name))).toEqual(new Set(["organization", "post", "user"]))
    expect(Object.isFrozen(config)).toBe(true)
  })

  it("checks every distinct target for a representation hook on either route handler", () => {
    for (const option of ["orgHook", "orgListHook"] as const) {
      expect(() => buildCrudIncludeConfig(entities({ [option]: true }).user, noSink, optionsFor())).toThrow('Entity "user" includes entity "organization", which declares a representation hook (projectResult); an included row cannot reproduce it. Fix: remove the hook or the include.')
    }
    const listOnlyHook = entities({ orgListHook: true })
    expect(() => buildCrudIncludeConfig(listOnlyHook.user, noSink, optionsFor())).toThrow(ConfigurationError)
  })

  it("names the include path and the disabled route", () => {
    expect(() => buildCrudIncludeConfig(entities({ orgDetailDisabled: true }).user, noSink, optionsFor())).toThrow('Entity "user" include path "org" reads entity "organization", whose detail route is disabled, so related rows could not be read. Fix: enable that route on the target entity, or remove the include.')
    expect(() => buildCrudIncludeConfig(entities({ postListDisabled: true }).user, noSink, optionsFor())).toThrow('Entity "user" include path "posts" reads entity "post", whose list route is disabled, so related rows could not be read. Fix: enable that route on the target entity, or remove the include.')
  })

  it("requires an audit sink only for a target that audits reads", () => {
    const sink = { auditSinkFactory: () => undefined }
    expect(() => buildCrudIncludeConfig(entities({ readAudit: true }).user, noSink, optionsFor())).toThrow('Entity "user" includes entity "organization", which audits reads, but no auditSinkFactory was provided to CRUD(), so the read could not be audited. Fix: pass an auditSinkFactory, or disable read audit on the target.')
    expect(() => buildCrudIncludeConfig(entities({ readAudit: true }).user, sink, optionsFor())).not.toThrow()
    expect(() => buildCrudIncludeConfig(entities({ orgAudit: "no-read" }).user, noSink, optionsFor())).not.toThrow()
    expect(() => buildCrudIncludeConfig(entities().user, noSink, optionsFor())).not.toThrow()
  })
})

describe("the include reader's guards", () => {
  it("refuses a target that is not one of the route's include targets", async () => {
    const { config, request, context, persistence } = await capture()
    const reader = new CrudIncludeReader(config, request, context, persistence)
    await expect(reader.authorize(entities().organization)).rejects.toThrow('Entity "organization" is not an include target of this route.')
  })

  it("refuses to read a target before it was authorized", async () => {
    const { config, request, context, persistence, h } = await capture()
    const reader = new CrudIncludeReader(config, request, context, persistence)
    await expect(reader.readPage(readRequest(h.graph.organization))).rejects.toThrow('Entity "organization" was read before it was authorized, which would skip its authorization. Fix: authorize every include target before reading it.')
  })
})

describe("the request's cancellation reaches every included read", () => {
  it("guards the lookups with the request's io and the system clock", async () => {
    const { context } = await capture()
    const call = seen.guard.find((entry) => (entry.options.io as { signal?: unknown } | undefined)?.signal === context.signal)
    expect(call).toBeDefined()
    expect(typeof (call!.options.clock as { now(): unknown }).now()).toBe("object")
  })

  it("hands the request's io to the batched attach", async () => {
    const { context } = await capture()
    expect(seen.attach).toHaveLength(1)
    expect((seen.attach[0]!.io as { signal: AbortSignal }).signal).toBe(context.signal)
  })

  it("passes the request's io to attach for the rows it was given", async () => {
    const { context } = await capture()
    const attach = vi.fn(async (rows: readonly Row[]) => rows.map((row) => ({ ...row })))
    const reader = { audit: vi.fn(async () => undefined) }
    const rows = await attachRequestedIncludes({ shared: { options: { tag: "options" } } as never, prepared: { plan: {} as never, attach } as never, reader: reader as never, request: new Request("https://example.test/"), context, rows: [{ id: "u1" }] })
    expect(rows).toEqual([{ id: "u1" }])
    expect(attach).toHaveBeenCalledWith([{ id: "u1" }], { io: expect.objectContaining({ signal: context.signal }) })
    expect(reader.audit).toHaveBeenCalledWith({ tag: "options" }, expect.any(Request), expect.anything())
  })
})

describe("the lookup an included read sends", () => {
  const lookups = (h: Awaited<ReturnType<typeof capture>>["h"]) => h.store.calls.filter((call) => call.method === "findMany" && call.entity === "organization")

  it("sorts by the target's primary key, and by id when it declares none", async () => {
    const { h, config, request, context, persistence } = await capture()
    const options = config.targets.get(h.graph.organization)!
    const reader = new CrudIncludeReader(config, request, context, persistence)
    await reader.authorize(h.graph.organization)
    h.store.calls.length = 0
    await reader.readPage(readRequest(h.graph.organization))
    expect(lookups(h).at(-1)!.sort).toEqual([{ field: "id", direction: "asc" }])
    const keyed = { ...config, targets: new Map([[h.graph.organization, { ...options, entity: { ...options.entity, primaryKey: "name" } }]]) } as CrudIncludeConfig
    const keyedReader = new CrudIncludeReader(keyed, request, context, persistence)
    await keyedReader.authorize(h.graph.organization)
    h.store.calls.length = 0
    await keyedReader.readPage(readRequest(h.graph.organization))
    expect(lookups(h).at(-1)!.sort).toEqual([{ field: "name", direction: "asc" }])
  })

  it("conjoins the structural scope and the read scope with the key membership, each only when it exists", async () => {
    const rows = Predicate_rows()
    const { h, config, request, context, persistence } = await capture({ policies: { organization: { rows } } })
    const reader = new CrudIncludeReader(config, request, context, persistence)
    await reader.authorize(h.graph.organization)
    h.store.calls.length = 0
    await reader.readPage(readRequest(h.graph.organization))
    const scoped = JSON.stringify(lookups(h).at(-1)!.filter)
    expect(scoped).toContain("t1")
    expect(scoped).toContain("Org One")
    expect(scoped).toContain("o2")

    // A reader with neither structural nor read scope (a public route's anonymous caller): the lookup carries the keys only.
    const open = new CrudIncludeReader(config, request, context, persistence)
    ;(open as unknown as { access: Map<unknown, unknown> }).access.set(h.graph.organization, { options: config.targets.get(h.graph.organization), bundle: undefined, readScopeFilter: undefined, structural: undefined })
    h.store.calls.length = 0
    await open.readPage(readRequest(h.graph.organization))
    const keysOnly = JSON.stringify(lookups(h).at(-1)!.filter)
    expect(keysOnly).toContain("o2")
    expect(keysOnly).not.toContain("structural-marker")
    expect(keysOnly).not.toContain("read-marker")

    // Structural scope without a read scope, and the read scope without a structural one.
    const only = (extra: Record<string, unknown>) => {
      const reader2 = new CrudIncludeReader(config, request, context, persistence)
      ;(reader2 as unknown as { access: Map<unknown, unknown> }).access.set(h.graph.organization, { options: config.targets.get(h.graph.organization), bundle: undefined, readScopeFilter: undefined, structural: undefined, ...extra })
      return reader2
    }
    h.store.calls.length = 0
    await only({ structural: Predicate.eq("scopeField", "structural-marker") }).readPage(readRequest(h.graph.organization))
    const structuralOnly = JSON.stringify(lookups(h).at(-1)!.filter)
    expect(structuralOnly).toContain("structural-marker")
    expect(structuralOnly).not.toContain("read-marker")
    h.store.calls.length = 0
    await only({ readScopeFilter: Predicate.eq("readField", "read-marker") }).readPage(readRequest(h.graph.organization))
    const readOnly = JSON.stringify(lookups(h).at(-1)!.filter)
    expect(readOnly).toContain("read-marker")
    expect(readOnly).not.toContain("structural-marker")
  })
})

describe("the read audit of included reads", () => {
  const reads = async (options: { readonly mutate?: (target: any) => any; readonly anonymous?: boolean } = {}) => {
    const { h, config, request, context, persistence } = await capture({ entityOptions: { readAudit: true }, auditRecords: [] })
    const target = h.graph.organization
    const base = config.targets.get(target)!
    const targets = new Map([[target, options.mutate ? options.mutate(base) : base]])
    const caller = { ...context }
    const reader = new CrudIncludeReader({ ...config, targets } as CrudIncludeConfig, request, caller, persistence)
    await reader.authorize(target)
    await reader.readPage(readRequest(target))
    await reader.readPage(readRequest(target, { keys: ["o1"] }))
    // The caller is authorized and read as itself; only the audit sees it anonymous.
    if (options.anonymous) Object.assign(caller, asAnonymous(context))
    return { reader, request }
  }
  const written: unknown[] = []
  const runtime = { auditSinkFactory: () => ({ write: (record: unknown) => { written.push(record); return Promise.resolve() } }) } as never
  const shared = { deps: {} } as never
  beforeEach(() => { written.length = 0 })

  it("writes one record per audited target with the rows it read in total", async () => {
    const { reader, request } = await reads()
    await reader.audit(runtime, request, shared)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ action: "organization.readList", resourceType: "organization", resourceId: "", tenantId: "t1", metadata: { via: "include", resultCount: 3 } })
  })

  it("writes nothing for an anonymous caller", async () => {
    const { reader, request } = await reads({ anonymous: true })
    await reader.audit(runtime, request, shared)
    expect(written).toEqual([])
  })

  it("writes nothing, and does not fail, when no sink is configured", async () => {
    const { reader, request } = await reads()
    await expect(reader.audit({} as never, request, shared)).resolves.toBeUndefined()
    expect(written).toEqual([])
  })

  it.each([
    ["has no audit configuration", (options: any) => ({ ...options, audit: undefined })],
    ["does not audit reads", (options: any) => ({ ...options, audit: { ...options.audit, readAudit: false } })],
    ["has auditing disabled", (options: any) => ({ ...options, audit: { ...options.audit, enabled: false } })],
  ])("writes nothing for a target that %s", async (_label, mutate) => {
    const { reader, request } = await reads({ mutate })
    await reader.audit(runtime, request, shared)
    expect(written).toEqual([])
  })

  it("keeps the read when the sink fails", async () => {
    const { reader, request } = await reads()
    await expect(reader.audit({ auditSinkFactory: () => ({ write: () => Promise.reject(new Error("sink down")) }) } as never, request, shared)).resolves.toBeUndefined()
  })
})

import { Predicate } from "@xonava/core/domain"
function Predicate_rows() { return Predicate.eq("name", "Org One") }

// Keeps the helpers above referenced when only some suites run.
void json
