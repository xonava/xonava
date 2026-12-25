import { beforeEach, describe, expect, it } from "vitest"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { bindEntity, bindRoute, type UnboundRuntime } from "../routeBindings"
import { CRUD } from "../crud"
import { applicationWorld, mutationOf, ordersWith, publicRead, readOf, LIMIT, send } from "./applicationFixture"

const orders = ordersWith()
let runtime: UnboundRuntime
beforeEach(() => { runtime = applicationWorld().runtime })
const resolver = (key: string, kinds: readonly string[]) => ({ key, definitionVersion: 1, allowedTargetKinds: kinds, resolver: { key, resolve: async () => createVerifiedScopeResolution(key, { kind: "tenant", tenantId: "t1" }) } })
const withResolvers = (...resolvers: ReturnType<typeof resolver>[]): UnboundRuntime => ({ ...runtime, requestNormalization: { ...runtime.requestNormalization, resolverBindings: new Map(resolvers.map((entry) => [entry.key, entry])) } }) as never
const bindingsOf = (bound: ReturnType<typeof bindRoute>) => bound.requestNormalization.routeBindings as Record<string, any>

describe("bindRoute", () => {
  it("makes the binding of a read and of a mutation from the declaration, and keeps the others", () => {
    const read = bindRoute(runtime, readOf(orders))
    const both = bindingsOf(bindRoute(read, mutationOf(orders)))
    expect(both.titledOrders).toEqual({
      routeKey: "titledOrders", method: "GET", pathTemplate: "/orders/titled/:title", exposure: "authenticated", operationKey: "titledOrders", scopeResolution: { kind: "resolver", resolverKey: "tenant", allowedTargetKinds: ["tenant"] },
      definitionVersion: 1, transport: "http", anonymousPrincipal: { allowed: false }, inputPolicy: {}, outputPolicy: {}, mutation: { allowed: false }, authorizationPlanKey: "sales",
    })
    expect(both.renameOrder).toMatchObject({ method: "POST", pathTemplate: "/orders/:id/rename", operationKey: "sales.renameOrder", mutation: { allowed: true } })
    expect(Object.isFrozen(both.renameOrder)).toBe(true)
    expect(runtime.requestNormalization.routeBindings).toBeUndefined()
  })

  it("chooses the resolver for the scope, and asks when there are several", () => {
    const read = readOf(orders)
    expect(() => bindRoute(withResolvers(resolver("p", ["platform"])), read)).toThrow('Read "titledOrders" runs in a tenant scope, but no scope resolver')
    const several = withResolvers(resolver("a", ["tenant"]), resolver("b", ["tenant", "platform"]))
    expect(() => bindRoute(several, read)).toThrow("the resolvers a, b can all resolve one")
    expect(bindingsOf(bindRoute(several, read, { scopeResolvers: { tenant: "b" } })).titledOrders.scopeResolution).toEqual({ kind: "resolver", resolverKey: "b", allowedTargetKinds: ["tenant"] })
    expect(() => bindRoute(several, mutationOf(orders), { scopeResolvers: { tenant: "c" } })).toThrow('Mutation "renameOrder": scopeResolvers names "c"')
  })

  it("uses the scope of the runtime for a declaration that names no entity", () => {
    const plain = readOf(orders, { returns: "plain", cache: undefined })
    expect(() => bindRoute({ ...withResolvers(resolver("t", ["tenant"])), scope: { scope: "platform" } } as never, plain)).toThrow("runs in a platform scope")
    expect(bindingsOf(bindRoute(runtime, mutationOf(orders, {}, {}, "forbidden"))).renameOrder.scopeResolution.allowedTargetKinds).toEqual(["tenant"])
  })
})

describe("bindEntity", () => {
  it("binds the enabled routes, and only the named ones as public", () => {
    const definition = ordersWith({ routes: { update: false }, publicRead, rateLimit: { list: LIMIT } })
    const bindings = bindingsOf(bindEntity(runtime, definition, { path: "/shop/orders", publicRoutes: ["list"] }))
    expect(Object.entries(bindings).map(([key, value]) => [key, value.routeKey, value.method, value.pathTemplate, value.exposure, value.anonymousPrincipal.allowed, value.mutation.allowed])).toEqual([
      ["list", "sales.list", "GET", "/shop/orders", "public", true, false],
      ["detail", "sales.detail", "GET", "/shop/orders/:id", "authenticated", false, false],
      ["create", "sales.create", "POST", "/shop/orders", "authenticated", false, true],
      ["delete", "sales.delete", "DELETE", "/shop/orders/:id", "authenticated", false, true],
    ])
  })

  it("replaces the routes of another entity and keeps declared ones", () => {
    const first = bindEntity(bindRoute(runtime, readOf(orders)), orders, { path: "/a" })
    const second = bindingsOf(bindEntity(first, ordersWith({ routes: { detail: false, create: false, update: false, delete: false } }), { path: "/b" }))
    expect(Object.keys(second)).toEqual(["titledOrders", "list"])
    expect(second.list.pathTemplate).toBe("/b")
  })

  it.each([["orders"], ["/"], ["/orders/"], ["/orders/:id"], ["/orders/{id}"], ["/orders?x"], ["/or ders"], ["//orders"], [undefined]])("refuses the path %s", (path) => {
    expect(() => bindEntity(runtime, orders, { path } as never)).toThrow('Entity "Order" has no usable path')
  })

  it("refuses public writes, a public route that is off, a copy and an entity without routes", () => {
    expect(() => bindEntity(runtime, orders, { path: "/a", publicRoutes: ["create"] } as never)).toThrow("may name only list and detail")
    expect(() => bindEntity(runtime, orders, { path: "/a", publicRoutes: "list" } as never)).toThrow("may name only list and detail")
    expect(() => bindEntity(runtime, ordersWith({ routes: { detail: false } }), { path: "/a", publicRoutes: ["detail"] })).toThrow("publicRoutes names detail, which the entity turns off")
    expect(() => bindEntity(runtime, { ...orders } as never, { path: "/a" })).toThrow("defineEntity()")
    expect(() => bindEntity(runtime, ordersWith({ routes: { list: false, detail: false, create: false, update: false, delete: false } }), { path: "/a" })).toThrow("turns every route off")
  })
})

describe("a binding that changes after its handler was built", () => {
  it("does not open a private list, nor serve a public one as private", async () => {
    const { runtime } = applicationWorld()
    const catalog = ordersWith({ publicRead, rateLimit: { list: LIMIT } })
    const anonymous = () => send("GET", "/orders", { user: undefined })
    const isPrivate = bindEntity(runtime, catalog, { path: "/orders" }), isPublic = bindEntity(runtime, catalog, { path: "/orders", publicRoutes: ["list"] })
    for (const [from, to] of [[isPrivate, isPublic], [isPublic, isPrivate]] as const) {
      const routeBindings = { ...from.requestNormalization.routeBindings } as Record<string, unknown>
      const { list } = CRUD(catalog, { ...from, requestNormalization: { ...from.requestNormalization, routeBindings } } as never)
      expect((await list(anonymous())).status).toBe(from === isPublic ? 200 : 401)
      routeBindings.list = to.requestNormalization.routeBindings.list
      expect((await list(anonymous())).status).toBe(500)
    }
  })
})
