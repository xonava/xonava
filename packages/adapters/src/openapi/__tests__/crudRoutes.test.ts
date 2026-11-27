import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { resolveCrudRoutes } from "../crudRoutes"
import { binding, bindings, resource } from "./openapiFixtures"

describe("resolving CRUD routes from compiled bindings", () => {
  it("resolves each enabled route to its method, path and exposure", () => {
    const routes = resolveCrudRoutes(resource())
    expect(routes.map((route) => `${route.action} ${route.method} ${route.path} ${route.exposure} ${route.routeKey}`)).toEqual([
      "list GET /orders authenticated route.list",
      "detail GET /orders/{id} authenticated route.detail",
      "create POST /orders authenticated route.create",
      "update PATCH /orders/{id} authenticated route.update",
      "delete DELETE /orders/{id} authenticated route.delete",
    ])
  })

  it("accepts a lower-case method and a public read", () => {
    const routes = resolveCrudRoutes(resource({ routeBindings: bindings("/orders", undefined, { list: { method: "get", exposure: "public" }, detail: { exposure: "public" } }), input: {} }))
    expect(routes[0]).toMatchObject({ method: "GET", exposure: "public" })
    expect(routes[1]).toMatchObject({ exposure: "public" })
  })

  it("requires a binding for an enabled route and refuses one for a disabled route", () => {
    expect(() => resolveCrudRoutes(resource({ routeBindings: bindings("/orders", ["list", "detail", "create", "update"]) }))).toThrow(new ConfigurationError('Module "shop.orders" route "delete": the entity enables this route but no route binding is given.'))
    expect(() => resolveCrudRoutes(resource({ input: { routes: { delete: false } } }))).toThrow(new ConfigurationError('Module "shop.orders" route "delete": the entity disables this route but a route binding is given.'))
    expect(resolveCrudRoutes(resource({ input: { routes: { delete: false } }, routeBindings: bindings("/orders", ["list", "detail", "create", "update"]) }))).toHaveLength(4)
  })

  it("refuses a binding the handler would not serve", () => {
    const only = (action: "list" | "detail" | "create" | "update" | "delete", overrides: Parameters<typeof binding>[2]) => resource({ routeBindings: { ...bindings("/orders"), [action]: binding(action, "/orders", overrides) } })
    expect(() => resolveCrudRoutes(only("create", { method: "PUT" }))).toThrow('route "create": route binding "route.create" uses PUT, but the handler answers POST.')
    expect(() => resolveCrudRoutes(only("list", { transport: "grpc" as never }))).toThrow('route binding "route.list" is not an HTTP route.')
    expect(() => resolveCrudRoutes(only("list", { exposure: "internal" as never }))).toThrow('route binding "route.list" has an unknown exposure.')
    expect(() => resolveCrudRoutes(only("create", { exposure: "public" }))).toThrow('route binding "route.create" is public, but the create handler refuses an anonymous caller.')
    expect(() => resolveCrudRoutes(only("update", { exposure: "public" }))).toThrow("the update handler refuses an anonymous caller")
    expect(() => resolveCrudRoutes(only("delete", { exposure: "public" }))).toThrow("the delete handler refuses an anonymous caller")
    expect(() => resolveCrudRoutes(only("detail", { operationKey: "other.detail" }))).toThrow('is bound to operation "other.detail", but the handler runs "shop.orders.detail".')
  })

  it("requires record routes to end in the id the handler reads", () => {
    for (const action of ["detail", "update", "delete"] as const) {
      expect(() => resolveCrudRoutes(resource({ routeBindings: { ...bindings("/orders"), [action]: binding(action, "/orders", { pathTemplate: "/orders/:orderId" }) } }))).toThrow(`route "${action}": path "/orders/:orderId" must end with "/:id", the only path parameter the handler reads.`)
    }
  })

  it("requires a literal collection path, checking each route on its own", () => {
    const listOnly = (path: string) => resource({ routeBindings: bindings(path, ["list"]), input: { routes: { detail: false, create: false, update: false, delete: false } } })
    for (const path of ["/", "orders", "/orders/", ""]) {
      expect(() => resolveCrudRoutes(listOnly(path))).toThrow(`Module "shop.orders" route "list": path "${path}" must start with "/", name at least one segment and not end with "/".`)
    }
    for (const [path, segment] of [["/orders/:tenant", ":tenant"], ["/a b", "a b"], ["/a//b", ""], ["/./orders", "."], ["/orders/..", ".."], ["/a{b}", "a{b}"]] as const) {
      expect(() => resolveCrudRoutes(listOnly(path))).toThrow(`Module "shop.orders" route "list": path "${path}" has segment "${segment}"; only literal segments are served, and the record id is the final ":id".`)
    }
    for (const path of ["/a.b/c-d_e~f", "/x!$&'()*+,;=@%41", "/a/b/c/d"]) expect(resolveCrudRoutes(listOnly(path))[0]!.path).toBe(path)
    const detailOnly = resource({ routeBindings: bindings("/orders", ["detail"]), input: { routes: { list: false, create: false, update: false, delete: false } } })
    expect(resolveCrudRoutes(detailOnly)[0]!.path).toBe("/orders/{id}")
    const detailAt = (path: string) => resource({ routeBindings: { detail: binding("detail", path.slice(0, -4)) }, input: { routes: { list: false, create: false, update: false, delete: false } } })
    expect(() => resolveCrudRoutes(detailAt("/ord ers/:id"))).toThrow('route "detail": path "/ord ers" has segment "ord ers"')
  })

  it("requires every route of a module to share one collection path", () => {
    expect(() => resolveCrudRoutes(resource({ routeBindings: { ...bindings("/orders"), list: binding("list", "/elsewhere") } }))).toThrow("Module \"shop.orders\": its routes must share one collection path, but they use /elsewhere, /orders.")
    expect(() => resolveCrudRoutes(resource({ routeBindings: { ...bindings("/orders"), detail: binding("detail", "/elsewhere") } }))).toThrow("its routes must share one collection path, but they use /elsewhere, /orders.")
    expect(() => resolveCrudRoutes(resource({ routeBindings: { ...bindings("/orders"), detail: binding("detail", "/zeta"), create: binding("create", "/alpha") } }))).toThrow("but they use /alpha, /orders, /zeta.")
  })

  it("reads bindings as own properties only", () => {
    const inherited = Object.create({ list: binding("list", "/orders") }) as Record<string, unknown>
    expect(() => resolveCrudRoutes(resource({ routeBindings: inherited as never, input: { routes: { detail: false, create: false, update: false, delete: false } } }))).toThrow("enables this route but no route binding is given")
  })
})
