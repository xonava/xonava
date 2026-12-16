import { describe, expect, it } from "vitest"
import { ConfigurationError, defineAbacModule, type AbacPolicy } from "../../domain"
import { defineEntity } from "../defineEntity"
import { assertPublicReadIncludes } from "../publicReadIncludes"

const catalog = defineAbacModule({ moduleKey: "pub.item", actions: ["read"], capabilities: [], fields: { status: { key: "status", type: "string", operators: ["equals"] } } })
const policy = (over: Partial<AbacPolicy> = {}): AbacPolicy => ({
  source: { policyId: "p", scopeType: "tenant_default" }, moduleKey: "pub.item", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "status", operator: "equals", value: "published" }] }, userFilters: { logic: "AND", conditions: [] } } },
  ...over,
})
const limits = { maxPageSize: 10, maxOffset: 100, maxPredicateNodes: 5, maxSortFields: 1 }
const limit = { max: 5, timeWindow: "1 minute", consistency: "best-effort" } as const
const make = (publicRead: unknown, extra: Record<string, unknown> = {}) => defineEntity({
  moduleKey: "pub.item", routes: { create: false, update: false, delete: false }, cache: false, audit: false,
  entity: { name: "pub_item", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, title: { type: "string" }, status: { type: "string" } } },
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, filterableColumns: ["id"], sortableColumns: ["id"], listDefaults: { sortColumn: "id" },
  rateLimit: { list: limit, detail: limit }, publicRead, ...extra,
} as never)
const good = (over: Record<string, unknown> = {}) => ({ catalog, list: { policies: [policy()], fields: ["id", "title"], limits }, detail: { policies: [policy()], fields: ["id", "title"] }, ...over })

describe("entity publicRead declaration", () => {
  it("accepts a complete declaration and freezes it", () => {
    const definition = make(good())
    expect(Object.isFrozen(definition.publicRead)).toBe(true)
  })

  it.each<[string, unknown, RegExp]>([
    ["no projection fields", good({ detail: { policies: [policy()], fields: [] } }), /fields/],
    ["a field that does not exist", good({ detail: { policies: [policy()], fields: ["id", "ghost"] } }), /ghost/],
    ["the tenant field", good({ detail: { policies: [policy()], fields: ["id", "tenantId"] } }), /tenantId/],
    ["no limits on a list", good({ list: { policies: [policy()], fields: ["id"] } }), /limits/],
    ["an oversized page", good({ list: { policies: [policy()], fields: ["id"], limits: { ...limits, maxPageSize: 101 } } }), /maxPageSize/],
    ["only deny policies", good({ detail: { policies: [policy({ effect: "deny" })], fields: ["id"] } }), /allow/],
    ["a role-scoped policy", good({ detail: { policies: [policy({ source: { policyId: "p", scopeType: "role" } as never })], fields: ["id"] } }), /scope/i],
    ["a policy for another module", good({ detail: { policies: [policy({ moduleKey: "other" })], fields: ["id"] } }), /module/i],
    ["an unknown key", good({ extra: true }), /extra|unknown/i],
  ])("refuses %s", (_name, publicRead, message) => {
    expect(() => make(publicRead)).toThrow(ConfigurationError)
    expect(() => make(publicRead)).toThrow(message)
  })

  it("refuses a declaration for a route without a rate limit, or with a fail-open one", () => {
    expect(() => make(good(), { rateLimit: { list: limit } })).toThrow(ConfigurationError)
    expect(() => make(good(), { rateLimit: { list: limit, detail: { ...limit, failureMode: "fail-open" } } })).toThrow(ConfigurationError)
  })

  it("refuses a capability-gated entity and a system-scoped entity", () => {
    expect(() => make(good(), { policy: { capability: "x.read" } })).toThrow(ConfigurationError)
    expect(() => make(good(), { entityScope: { kind: "system" }, entity: { name: "pub_item", fields: { id: { type: "string" }, title: { type: "string" }, status: { type: "string" } } } })).toThrow(ConfigurationError)
  })

  it("refuses a declaration that is not plain data", () => {
    class Forged { catalog = catalog; list = good().list }
    expect(() => make(new Forged())).toThrow(ConfigurationError)
    expect(() => make(Object.assign(Object.create({ list: good().list }), { catalog }))).toThrow(ConfigurationError)
  })
})

describe("assertPublicReadIncludes", () => {
  it("refuses a public route whose entity declares no public read", () => {
    const definition = make(undefined)
    expect(() => assertPublicReadIncludes(definition as never, "list")).toThrow(ConfigurationError)
    expect(() => assertPublicReadIncludes(definition as never, "list")).toThrow(/publicRead\.list/)
  })
  it("accepts an entity with a declared read and no includes", () => {
    expect(() => assertPublicReadIncludes(make(good()) as never, "detail")).not.toThrow()
  })
})

describe("assertPublicReadIncludes across relations", () => {
  const abac = (moduleKey: string) => defineAbacModule({ moduleKey, actions: ["read"], capabilities: [], fields: { status: { key: "status", type: "string", operators: ["equals"] } } })
  const pol = (moduleKey: string) => policy({ moduleKey })
  const fields = { id: { type: "string" }, tenantId: { type: "string" }, title: { type: "string" }, status: { type: "string" }, parentId: { type: "string" } }
  const entity = (moduleKey: string, extra: Record<string, unknown>, pub?: { list?: string[]; detail?: string[] } | false) => defineEntity({
    moduleKey, routes: { create: false, update: false, delete: false }, cache: false, audit: false, entity: { name: moduleKey.replace(".", "_"), tenantField: "tenantId", fields },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, filterableColumns: ["id"], sortableColumns: ["id"], listDefaults: { sortColumn: "id" }, rateLimit: { list: limit, detail: limit },
    ...(pub === false ? {} : { publicRead: { catalog: abac(moduleKey), ...(pub?.list === undefined && pub?.detail !== undefined ? {} : { list: { policies: [pol(moduleKey)], fields: pub?.list ?? ["id", "parentId"], limits } }), ...(pub?.detail === undefined && pub?.list !== undefined ? {} : { detail: { policies: [pol(moduleKey)], fields: pub?.detail ?? ["id", "parentId"] } }) } }),
    ...extra,
  } as never)
  const graph = (child: unknown, rootFields?: { list?: string[]; detail?: string[] }) => {
    const root: ReturnType<typeof defineEntity> = entity("pub.root", {
      relations: { parent: { kind: "many-to-one", target: () => child, localKey: "parentId", targetKey: "id" }, kids: { kind: "one-to-many", target: () => child, localKey: "id", targetKey: "parentId" } },
      includes: { list: ["parent", "kids"], detail: ["parent", "kids"] },
    }, rootFields)
    return root
  }

  it("accepts includes whose targets declare the matching public read", () => {
    const child = entity("pub.child", {})
    const root = graph(child)
    expect(() => assertPublicReadIncludes(root as never, "list")).not.toThrow()
    expect(() => assertPublicReadIncludes(root as never, "detail")).not.toThrow()
  })

  it("refuses a target without a public read, naming the route it needs", () => {
    const none = entity("pub.child", {}, false)
    expect(() => assertPublicReadIncludes(graph(none) as never, "detail")).toThrow(/includes "(parent|kids)", which reads entity "pub_child"; that entity declares no public (detail|list) read/)
    const listOnly = entity("pub.child", {}, { list: ["id", "parentId"] })
    // to-one needs a detail read, to-many a list read
    expect(() => assertPublicReadIncludes(graph(listOnly) as never, "detail")).toThrow(/includes "parent".*no public detail read/)
    const detailOnly = entity("pub.child", {}, { detail: ["id", "parentId"] })
    expect(() => assertPublicReadIncludes(graph(detailOnly) as never, "detail")).toThrow(/includes "kids".*no public list read/)
  })

  it("refuses a nested relation whose key the intermediate entity does not project", () => {
    const leaf = entity("pub.leaf", {})
    const make = (middleFields: string[]) => {
      const middle: ReturnType<typeof defineEntity> = entity("pub.middle", { relations: { leaf: { kind: "many-to-one", target: () => leaf, localKey: "parentId", targetKey: "id" } } }, { list: middleFields, detail: middleFields })
      return entity("pub.top", {
        relations: { middle: { kind: "many-to-one", target: () => middle, localKey: "parentId", targetKey: "id" } },
        includes: { list: ["middle", "middle.leaf"], detail: ["middle", "middle.leaf"] },
      })
    }
    expect(() => assertPublicReadIncludes(make(["id", "parentId"]) as never, "detail")).not.toThrow()
    expect(() => assertPublicReadIncludes(make(["id"]) as never, "detail")).toThrow(/Entity "pub_middle" public detail fields must list "parentId", the key of the included relation "middle.leaf"/)
  })
})
