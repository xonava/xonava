import { describe, expect, it } from "vitest"
import { ConfigurationError, defineAbacModule, type AbacPolicy } from "../../domain"
import { assertEntityPublicRead, publicReadPolicyScope, type PublicReadValidationInput } from "../publicRead"

const catalog = defineAbacModule({ moduleKey: "m", actions: ["read"], capabilities: [], fields: { status: { key: "status", type: "string", operators: ["equals"] } } })
const policy = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}, source: Record<string, unknown> = {}): AbacPolicy => ({
  source: { policyId: "p1", scopeType: "tenant_default", ...source }, moduleKey: "m", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "status", operator: "equals", value: "x" }] }, userFilters: { logic: "AND", conditions: [] } }, ...payload },
  ...over,
} as AbacPolicy)
const limits = { maxPageSize: 10, maxOffset: 100, maxPredicateNodes: 5, maxSortFields: 1 }
const route = { max: 5, timeWindow: "1 minute", consistency: "best-effort" } as const
const base = (over: Record<string, unknown> = {}): PublicReadValidationInput => ({
  entityName: "E", moduleKey: "m",
  fields: { id: {}, tenantId: {}, title: {}, status: {}, version: {}, deletedAt: {}, appId: {}, secret: {} },
  entity: { primaryKey: "id", tenantField: "tenantId", versionField: "version", deletedAtField: "deletedAt" },
  entityScope: { kind: "tenant" }, classifications: { secret: "restricted", title: "internal" }, routes: { list: true, detail: true },
  rateLimit: { list: route, detail: route }, policy: { skipCapabilityCheck: true }, crud: undefined, searchStrategy: undefined, listDefaults: { sortColumn: "id" },
  relations: undefined, includes: undefined, ...over,
} as PublicReadValidationInput)
const good = (over: Record<string, unknown> = {}) => ({ catalog, list: { policies: [policy()], fields: ["id", "title"], limits }, detail: { policies: [policy()], fields: ["id", "title"] }, ...over })
const list = (over: Record<string, unknown>) => good({ list: { policies: [policy()], fields: ["id", "title"], limits, ...over } })
const detail = (over: Record<string, unknown>) => good({ detail: { policies: [policy()], fields: ["id", "title"], ...over } })
const refuse = (publicRead: unknown, message: string, input: PublicReadValidationInput = base()) => {
  let error: unknown
  try { assertEntityPublicRead(input, publicRead) } catch (caught) { error = caught }
  expect(error, message).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

describe("assertEntityPublicRead", () => {
  it("accepts a declaration, and nothing declared", () => {
    expect(() => assertEntityPublicRead(base(), good())).not.toThrow()
    expect(() => assertEntityPublicRead(base(), undefined)).not.toThrow()
    expect(() => assertEntityPublicRead(base({ routes: { list: true, detail: false } }), { catalog, list: good().list })).not.toThrow()
  })

  it("derives the only policy scope an anonymous principal can match", () => {
    expect(publicReadPolicyScope({ kind: "tenant" })).toEqual({ mode: "tenant", scopeType: "tenant_default" })
    expect(publicReadPolicyScope({ kind: "application" })).toEqual({ mode: "platform", scopeType: "platform_default" })
  })

  it("refuses shapes that are not plain data", () => {
    refuse(null, 'Entity "E" publicRead must be an object.')
    refuse([], "must be an object")
    refuse(Object.assign(Object.create({ catalog }), { list: good().list }), "must be an object")
    refuse(good({ extra: 1 }), 'unknown key "extra". Allowed: catalog, list, detail.')
    refuse({ catalog }, "declares neither a list nor a detail read")
    refuse(good({ list: [] }), 'publicRead.list must be an object')
    refuse(list({ extra: 1 }), 'publicRead.list has unknown key "extra". Allowed: policies, fields, limits.')
    refuse(detail({ limits }), 'publicRead.detail has unknown key "limits". Allowed: policies, fields.')
  })

  it("refuses entities and routes that cannot be public", () => {
    refuse(good(), "cannot be declared for a system-scoped entity", base({ entityScope: { kind: "system" } as never }))
    refuse(good(), "requires policy.skipCapabilityCheck", base({ policy: {} }))
    refuse(good(), "requires policy.skipCapabilityCheck", base({ policy: { skipCapabilityCheck: true, customCapabilityKey: "m.read" } }))
    refuse(good(), "disables the detail route", base({ routes: { list: true, detail: false } }))
    refuse(good(), "disables the list route", base({ routes: { list: false, detail: true } }))
  })

  it("requires a real catalog for the module with the read action", () => {
    for (const bad of [undefined, null, {}, { ...catalog, moduleKey: 1 }, { ...catalog, fields: [] }, { ...catalog, actions: "read" }]) refuse(good({ catalog: bad }), ".catalog must be an ABAC module catalog")
    refuse(good({ catalog: { ...catalog, moduleKey: "other" } }), '.catalog is for module "other", not "m"')
    refuse(good({ catalog: { ...catalog, actions: ["write"] } }), '.catalog does not list the "read" action')
    refuse(good({ catalog: { ...catalog, fields: { ghost: {} } } }), '.catalog lists "ghost", which is not a field of the entity')
  })

  it("requires an explicit, unique projection of public fields", () => {
    refuse(list({ fields: undefined }), "publicRead.list.fields must list the fields an anonymous response carries; there is no \"all fields\" form")
    refuse(list({ fields: [] }), "there is no \"all fields\" form")
    refuse(list({ fields: "id" }), "there is no \"all fields\" form")
    refuse(detail({ fields: ["id", "id"] }), "publicRead.detail.fields lists a field twice")
    refuse(detail({ fields: ["id", "ghost"] }), 'lists "ghost", which is not a field of the entity')
    refuse(detail({ fields: ["id", 3] }), 'lists "3", which is not a field of the entity')
    refuse(detail({ fields: ["toString"] }), 'lists "toString", which is not a field of the entity')
    for (const structural of ["tenantId", "version", "deletedAt"]) refuse(detail({ fields: ["id", structural] }), `cannot list "${structural}": it is a tenant, scope, version or soft-delete field`)
    refuse(good({ detail: { policies: [policy({}, {}, { scopeType: "platform_default" })], fields: ["id", "appId"] }, list: undefined }), 'cannot list "appId"', base({ entityScope: { kind: "application", field: "appId" } as never }))
    refuse(detail({ fields: ["id", "secret"] }), 'cannot list "secret": it is classified restricted')
    refuse(detail({ fields: ["id", "secret"] }), "classified confidential", base({ classifications: { secret: "confidential" } }))
    expect(() => assertEntityPublicRead(base({ classifications: { constructor: "restricted" } as never }), detail({ fields: ["id", "title"] }))).not.toThrow()
    refuse(detail({ fields: ["id", "status"] }), 'cannot list "status"', base({ optimisticVersionField: "status" }))
    refuse(detail({ fields: ["id", "status"] }), 'cannot list "status"', base({ softDeleteField: "status" }))
  })

  it("accepts a plain field classified below restricted", () => {
    expect(() => assertEntityPublicRead(base({ classifications: { title: "internal" } }), detail({ fields: ["id", "title"] }))).not.toThrow()
  })

  it("accepts only anonymous-safe policies", () => {
    refuse(detail({ policies: undefined }), "publicRead.detail.policies must hold at least one policy")
    refuse(detail({ policies: [] }), "must hold at least one policy")
    for (const bad of [null, "p", { source: {}, payload: [] }, { source: [], payload: {} }]) refuse(detail({ policies: [bad] }), "holds a value that is not a policy")
    refuse(detail({ policies: [policy({ moduleKey: "other" })] }), 'policy "p1" is for module "other", not "m"')
    refuse(detail({ policies: [policy({}, {}, { scopeType: "role" })] }), 'has scope type "role"')
    refuse(detail({ policies: [policy({}, {}, { scopeType: "platform_default" })] }), 'only "tenant_default" applies to this entity')
    refuse(detail({ policies: [policy({}, {}, { scopeType: "tenant_default" })] }), 'only "platform_default" applies', base({ entityScope: { kind: "application", field: "appId" } as never }))
    refuse(detail({ policies: [policy({}, {}, { startsAt: "2026-01-01T00:00:00.000Z" })] }), 'policy "p1" declares an activity window')
    refuse(detail({ policies: [policy({}, {}, { endsAt: "2026-01-01T00:00:00.000Z" })] }), "declares an activity window")
    expect(() => assertEntityPublicRead(base(), detail({ policies: [policy({}, {}, { startsAt: null, endsAt: null })] }))).not.toThrow()
    refuse(detail({ policies: [policy({ effect: "maybe" })] }), 'policy "p1" has an invalid effect')
    for (const actions of [[], ["read", "read"], ["write"], "read"]) refuse(detail({ policies: [policy({}, { actions })] }), 'must govern exactly the "read" action')
    refuse(detail({ policies: [policy({}, { capabilities: ["x"] })] }), "cannot grant capabilities to an anonymous principal")
    refuse(detail({ policies: [policy({}, { capabilities: undefined })] }), "cannot grant capabilities to an anonymous principal")
    refuse(detail({ policies: [policy({}, { fieldAccess: { write: ["title"] } })] }), "cannot grant write access")
    expect(() => assertEntityPublicRead(base(), detail({ policies: [policy({}, { fieldAccess: { write: [] } })] }))).not.toThrow()
    const withUser = { version: 2, systemScope: { logic: "AND", conditions: [{ field: "status", operator: "equals", value: "x" }] }, userFilters: { logic: "AND", conditions: [{ userAttr: "department", operator: "equals", field: "status" }] } }
    refuse(detail({ policies: [policy({}, { conditions: withUser })] }), "reads a user attribute; an anonymous principal has none")
    const nested = { version: 2, systemScope: { logic: "AND", conditions: [{ logic: "OR", conditions: [{ field: "status", operator: "equals", userAttr: "x" }] }] }, userFilters: { logic: "AND", conditions: [] } }
    refuse(detail({ policies: [policy({}, { conditions: nested })] }), "reads a user attribute")
    refuse(detail({ policies: [policy({ effect: "deny" })] }), "holds no allow policy")
    expect(() => assertEntityPublicRead(base(), detail({ policies: [policy({ effect: "deny" }), policy()] }))).not.toThrow()
  })

  it("requires a fail-closed rate limit for the route", () => {
    refuse(good(), "publicRead.list requires a rate limit: declare rateLimit.list", base({ rateLimit: { detail: route } }))
    refuse(good(), "publicRead.detail requires a rate limit: declare rateLimit.detail", base({ rateLimit: { list: route } }))
    refuse(good(), "requires a rate limit: declare rateLimit.list", base({ rateLimit: undefined }))
    refuse(good(), "requires a rate limit that fails closed", base({ rateLimit: { list: { failureMode: "fail-open" }, detail: route } }))
    refuse(good(), "requires a rate limit that fails closed", base({ rateLimit: { list: route, detail: { failureMode: "fail-open" } } }))
    expect(() => assertEntityPublicRead(base({ rateLimit: { list: { failureMode: "fail-closed" }, detail: route } }), good())).not.toThrow()
  })

  it("requires bounded query limits on a list", () => {
    refuse(list({ limits: undefined }), "publicRead.list.limits is required: maxPageSize, maxOffset, maxPredicateNodes, maxSortFields")
    refuse(list({ limits: [] }), "limits is required")
    refuse(list({ limits: { ...limits, extra: 1 } }), 'limits has unknown key "extra"')
    for (const key of Object.keys(limits)) for (const bad of [undefined, 0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      refuse(list({ limits: { ...limits, [key]: bad } }), `publicRead.list.limits.${key} must be a positive safe integer`)
    }
    refuse(list({ limits: { ...limits, maxPageSize: 101 } }), "maxPageSize cannot exceed 100")
    expect(() => assertEntityPublicRead(base(), list({ limits: { ...limits, maxPageSize: 100 } }))).not.toThrow()
    expect(() => assertEntityPublicRead(base(), list({ limits: { ...limits, maxPageSize: 1 } }))).not.toThrow()
  })

  it("keeps the order, the search and the hooks inside the projection", () => {
    refuse(good(), 'default sort column "version" is not in the public fields', base({ listDefaults: { sortColumn: "version" } }))
    expect(() => assertEntityPublicRead(base({ listDefaults: undefined }), good())).not.toThrow()
    refuse(good(), "cannot use a fullText search strategy", base({ searchStrategy: { kind: "fullText" } }))
    expect(() => assertEntityPublicRead(base({ searchStrategy: { kind: "like" } }), good())).not.toThrow()
    refuse(good(), "list transformQuery or projectResult hook", base({ crud: { list: { transformQuery: () => undefined } } }))
    refuse(good(), "list transformQuery or projectResult hook", base({ crud: { list: { projectResult: () => undefined } } }))
    refuse(good(), "detail projectResult hook", base({ crud: { detail: { projectResult: () => undefined } } }))
    expect(() => assertEntityPublicRead(base({ crud: { list: {}, detail: {} } }), good())).not.toThrow()
    expect(() => assertEntityPublicRead(base({ crud: { detail: { projectResult: () => undefined } } }), { catalog, list: good().list })).not.toThrow()
    expect(() => assertEntityPublicRead(base({ crud: { list: { transformQuery: () => undefined } } }), { catalog, detail: good().detail })).not.toThrow()
  })

  it("requires the key of a first-level include in the projection", () => {
    const relations = { owner: { localKey: "title" }, deep: { localKey: "secret" } }
    refuse(detail({ fields: ["id"] }), 'publicRead.detail.fields must list "title", the key of the included relation "owner"', base({ relations, includes: { detail: ["owner"] } }))
    refuse(list({ fields: ["id"] }), 'publicRead.list.fields must list "title"', base({ relations, includes: { list: ["owner"] } }))
    expect(() => assertEntityPublicRead(base({ relations, includes: { detail: ["owner"] } }), detail({ fields: ["id", "title"] }))).not.toThrow()
    // A deeper path is checked once the targets resolve; a relation of another route is not this route's concern.
    expect(() => assertEntityPublicRead(base({ relations, includes: { detail: ["deep.x"] } }), detail({ fields: ["id"] }))).not.toThrow()
    expect(() => assertEntityPublicRead(base({ relations, includes: { list: ["owner"] } }), detail({ fields: ["id"] }))).not.toThrow()
    expect(() => assertEntityPublicRead(base({ relations: {}, includes: { detail: ["owner"] } }), detail({ fields: ["id"] }))).not.toThrow()
  })
})
