import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, createAnonymousPrincipal, type ExecutionScope } from "@xonava/core/domain"
import { articleCatalog, readPolicy, routeBinding } from "../../__tests__/publicReadFixture"
import { assertPublicReadRoute, isPublicRouteBinding, pickPublicFields, readConsistencyRouteFor, resolvePublicReadAccess } from "../publicRead"

const limits = { maxPageSize: 5, maxOffset: 50, maxPredicateNodes: 10, maxSortFields: 2 }
const publicRead = (): any => ({ catalog: articleCatalog, list: { policies: [readPolicy("pub.article", "status", "published")], fields: ["id", "title"], limits }, detail: { policies: [readPolicy("pub.article", "status", "published")], fields: ["title", "id"] } })
const route = { max: 3, timeWindow: "1 minute", consistency: "best-effort" } as const
const options = (over: Record<string, unknown> = {}, binding = routeBinding("pub.article", "list", "/a", "public")) => ({
  moduleKey: "pub.article", publicRead: publicRead(), adapterDeps: { resolveClientIp: () => "1.1.1.1" }, rateLimit: { list: route, detail: route }, policy: { skipCapabilityCheck: true },
  entityScope: { kind: "tenant" }, requestNormalization: { routeBindings: { list: binding, detail: binding } }, crud: undefined, ...over,
}) as never
const refuse = (opts: never, message: string) => {
  let error: unknown
  try { assertPublicReadRoute(opts, "list") } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

describe("assertPublicReadRoute", () => {
  it("accepts a fully declared public route", () => {
    expect(() => assertPublicReadRoute(options(), "list")).not.toThrow()
    expect(() => assertPublicReadRoute(options({ crud: { list: {}, detail: { afterCommit: () => undefined } } }), "list")).not.toThrow()
  })
  it("refuses everything the route could not enforce", () => {
    const prefix = 'CRUD route "list" of "pub.article" is bound to a public route, but '
    refuse(options({ publicRead: undefined }), `${prefix}the entity declares no public list read (publicRead.list)`)
    refuse(options({ publicRead: { catalog: articleCatalog, detail: publicRead().detail } }), "declares no public list read")
    refuse(options({ policy: {} }), `${prefix}the entity is gated by a capability key`)
    refuse(options({ adapterDeps: {} }), `${prefix}no resolveClientIp is configured`)
    refuse(options({ rateLimit: undefined }), `${prefix}the entity declares no rateLimit.list`)
    refuse(options({ rateLimit: { detail: route } }), "declares no rateLimit.list")
    refuse(options({}, { ...routeBinding("pub.article", "list", "/a", "public"), scopeResolution: { kind: "fixed", scope: { kind: "tenant", tenantId: "t" } as ExecutionScope } } as never), `${prefix}it does not resolve its scope`)
    refuse(options({ entityScope: undefined }), 'the entity scope "undefined" cannot be read publicly')
    refuse(options({ entityScope: { kind: "system" } }), 'the entity scope "system" cannot be read publicly')
    refuse(options({}, routeBinding("pub.article", "list", "/a", "public", ["tenant", "application"])), "may resolve a tenant or application scope and the entity is tenant-scoped")
    refuse(options({}, routeBinding("pub.article", "list", "/a", "public", ["application"])), "must resolve exactly a tenant scope")
    refuse(options({}, { ...routeBinding("pub.article", "list", "/a", "public"), anonymousPrincipal: { allowed: false } } as never), `${prefix}it has no anonymous principal`)
    refuse(options({}, { ...routeBinding("pub.article", "list", "/a", "public"), anonymousPrincipal: { allowed: true, principal: { ...createAnonymousPrincipal(), kind: "user" } } } as never), "no anonymous principal")
    refuse(options({ crud: { list: { projectResult: () => undefined } } }), `${prefix}the entity declares a list hook; a public read runs none, so the hook would be silently skipped.`)
    refuse(options({ crud: { list: { transformQuery: () => undefined } } }), "declares a list hook")
  })
})

describe("isPublicRouteBinding", () => {
  it("is true only for an own route compiled public", () => {
    const pub = routeBinding("m", "list", "/a", "public")
    const auth = routeBinding("m", "list", "/a", "authenticated")
    expect(isPublicRouteBinding({ routeBindings: { list: pub } } as never, "list")).toBe(true)
    expect(isPublicRouteBinding({ routeBindings: { list: auth } } as never, "list")).toBe(false)
    expect(isPublicRouteBinding({ routeBindings: { list: pub } } as never, "detail")).toBe(false)
    expect(isPublicRouteBinding({ routeBindings: {} } as never, "toString")).toBe(false)
    expect(isPublicRouteBinding({ routeBindings: Object.create({ list: pub }) } as never, "list")).toBe(false)
  })
})

describe("resolvePublicReadAccess", () => {
  it("builds one verified bundle and a partition bound to the policies and the projection", async () => {
    const opts = options()
    const access = await resolvePublicReadAccess(opts, "list")
    expect(access.route).toBe("list")
    expect(access.fields).toEqual(["id", "title"])
    expect(access.fieldSet.has("title")).toBe(true)
    expect(access.fieldSet.has("body")).toBe(false)
    expect(Object.isFrozen(access)).toBe(true)
    expect(access.partition).toMatch(new RegExp(`^public:${access.bundle.securityDigest}:`))
    expect(await resolvePublicReadAccess(opts, "list")).toBe(access)
    const detail = await resolvePublicReadAccess(opts, "detail")
    expect(detail).not.toBe(access)
    expect(detail.partition).not.toBe(access.partition)
    // the projection's order does not change the partition, its members do
    const other = options({ publicRead: { ...publicRead(), list: { ...publicRead().list, fields: ["title", "id"] } } })
    expect((await resolvePublicReadAccess(other, "list")).partition).toBe(access.partition)
    const wider = options({ publicRead: { ...publicRead(), list: { ...publicRead().list, fields: ["id", "title", "body"] } } })
    expect((await resolvePublicReadAccess(wider, "list")).partition).not.toBe(access.partition)
    const otherRoute = options({ publicRead: { ...publicRead(), detail: { policies: publicRead().list.policies, fields: ["id", "title"] } } })
    expect((await resolvePublicReadAccess(otherRoute, "detail")).partition).not.toBe(access.partition)
  })
  it("is refused when nothing is declared, and does not remember a failure", async () => {
    await expect(resolvePublicReadAccess(options({ publicRead: undefined }), "list")).rejects.toBeInstanceOf(ForbiddenError)
    await expect(resolvePublicReadAccess(options({ publicRead: { catalog: articleCatalog, detail: publicRead().detail } }), "list")).rejects.toBeInstanceOf(ForbiddenError)
    await expect(resolvePublicReadAccess(options({ entityScope: undefined }), "list")).rejects.toBeInstanceOf(ForbiddenError)
    const broken = options({ publicRead: { catalog: articleCatalog, list: { policies: [{ ...readPolicy("pub.article", "status", "published"), moduleKey: "other" }], fields: ["id"], limits } } })
    await expect(resolvePublicReadAccess(broken, "list")).rejects.toBeInstanceOf(Error)
    await expect(resolvePublicReadAccess(broken, "list")).rejects.toBeInstanceOf(Error)
  })
})

describe("pickPublicFields", () => {
  it("keeps only own projected fields", async () => {
    const access = await resolvePublicReadAccess(options(), "list")
    expect(pickPublicFields({ id: "1", title: "t", secret: "s" }, access)).toEqual({ id: "1", title: "t" })
    expect(pickPublicFields({ id: "1", secret: "s" }, access)).toEqual({ id: "1" })
    expect("title" in pickPublicFields(Object.create({ title: "inherited" }) as Record<string, unknown>, access)).toBe(false)
  })
})

describe("readConsistencyRouteFor", () => {
  it("lets a public route accept no class unless the entity declares one", () => {
    expect(readConsistencyRouteFor(undefined, "list", true)).toEqual({ allow: [], fallbackToPrimary: false })
    expect(readConsistencyRouteFor({ detail: { allow: ["eventual"] } } as never, "list", true)).toEqual({ allow: [], fallbackToPrimary: false })
    expect(readConsistencyRouteFor({ list: { allow: ["eventual"] } } as never, "list", true).allow).toEqual(["eventual"])
    expect(readConsistencyRouteFor(undefined, "list", false).allow.length).toBeGreaterThan(0)
  })
})
