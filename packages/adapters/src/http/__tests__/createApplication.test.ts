import { beforeEach, describe, expect, it } from "vitest"
import { createInMemoryLiveBus } from "@xonava/core/live"
import { InMemoryRateLimitStore } from "../../cache/inMemoryRateLimitStore"
import { createCrudClient, createOperationClient } from "../../client"
import { generateOpenApiDocument } from "../../openapi/generateOpenApiDocument"
import { CRUD } from "../crud"
import { createApplication } from "../createApplication"
import { createMutationHandler } from "../createMutationHandler"
import { createReadHandler } from "../createReadHandler"
import { bindEntity, bindRoute } from "../routeBindings"
import { applicationWorld, LIMIT, mutationOf, ordersWith, publicRead, readOf, send, type ApplicationWorld } from "./applicationFixture"

type Over = Record<string, unknown>
const orders = ordersWith()
const openapi = { title: "Orders", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "user" } } } as const
const everything = (world: ApplicationWorld, over: Over = {}) => createApplication({ runtime: world.runtime, entities: { orders: { definition: orders, path: "/orders" } }, reads: { titled: readOf(orders) }, mutations: { rename: mutationOf(orders) }, openapi, ...over } as never) as any

let world: ApplicationWorld
beforeEach(() => { world = applicationWorld() })

describe("createApplication", () => {
  it("gives the routes of every declaration, frozen, with the document and the client contracts", () => {
    const application = everything(world)
    expect(application.routes.map(({ name, method, path }: any) => `${name} ${method} ${path}`)).toEqual([
      "orders.list GET /orders", "orders.detail GET /orders/:id", "orders.create POST /orders", "orders.update PATCH /orders/:id", "orders.delete DELETE /orders/:id",
      "titled GET /orders/titled/:title", "rename POST /orders/:id/rename",
    ])
    expect(Object.keys(application.handlers)).toEqual(["orders", "titled", "rename"])
    expect(Object.keys(application.openapi.paths).sort()).toEqual(["/orders", "/orders/titled/{title}", "/orders/{id}", "/orders/{id}/rename"])
    for (const part of [application, application.handlers, application.routes, application.routes[0], application.clientContracts, application.clientContracts.resources, application.clientContracts.operations]) expect(Object.isFrozen(part)).toBe(true)
    expect(everything(world, { openapi: undefined }).openapi).toBeUndefined()
  })

  it("makes the document the generator makes from the same parts", () => {
    const application = everything(world)
    const bound = bindEntity(world.runtime, orders, { path: "/orders" })
    const [read, mutation] = [readOf(orders), mutationOf(orders)]
    expect(application.openapi).toEqual(generateOpenApiDocument({
      resources: [{ definition: orders, routeBindings: bound.requestNormalization.routeBindings, scope: world.runtime.scope } as never],
      operations: [read, mutation].map((declaration) => ({ contract: declaration.contract, binding: bindRoute(world.runtime, declaration).requestNormalization.routeBindings[declaration.contract.operationId]! })),
    }, openapi))
  })

  it("feeds the typed clients", async () => {
    const { handle, clientContracts } = everything(world)
    const fetch = (input: string | URL | Request, init?: RequestInit) => { const request = new Request(input, init); request.headers.set("cookie", "user=alice"); return handle(request) }
    const crud = createCrudClient(clientContracts.resources, { baseUrl: "https://api.example.com", fetch } as never) as any
    const operations = createOperationClient(clientContracts.operations, { baseUrl: "https://api.example.com", fetch } as never) as any
    expect(await crud.orders.get("1")).toMatchObject({ ok: true, data: { id: "1", title: "a" } })
    expect((await operations.titled({ params: { title: "a" } }))).toMatchObject({ ok: true })
    expect((await operations.rename({ params: { id: "1" }, body: { title: "new" } }))).toMatchObject({ ok: true })
    expect(world.rows().get("1")!.title).toBe("new")
  })

  const refusals: readonly (readonly [string, () => unknown, RegExp])[] = [
    ["nothing", () => createApplication(undefined as never), /needs an object/],
    ["an empty application", () => createApplication({ runtime: world.runtime }), /would answer nothing/],
    ["an unknown option", () => everything(world, { read: {} }), /unknown setting "read"/],
    ["a list of entities", () => everything(world, { entities: [] }), /entities must be an object/],
    ["no runtime", () => everything(world, { runtime: undefined }), /needs a runtime/],
    ["no request normalization", () => everything(world, { runtime: { ...world.runtime, requestNormalization: undefined } }), /needs a runtime/],
    ["an unknown runtime setting", () => everything(world, { runtime: { ...world.runtime, featureFlag: {} } }), /runtime has the unknown setting "featureFlag"/],
    ["route bindings by hand", () => everything(world, { runtime: { ...world.runtime, requestNormalization: { ...world.runtime.requestNormalization, routeBindings: {} } } }), /unknown setting "routeBindings"/],
    ["resources on the runtime", () => everything(world, { runtime: { ...world.runtime, resources: [] } }), /unknown setting "resources"/],
    ["an unknown adapter dependency", () => everything(world, { runtime: { ...world.runtime, adapterDeps: { ...world.runtime.adapterDeps, resolveAbacBundl: () => null } } }), /resolveAbacBundl/],
    ["an entity without its place", () => everything(world, { entities: { orders } }), /unknown setting|must be \{ definition, path \}/],
    ["an entry that is no object", () => everything(world, { entities: { orders: "orders" } }), /must be \{ definition, path \}/],
    ["a copied entity", () => everything(world, { entities: { orders: { definition: { ...orders }, path: "/orders" } } }), /defineEntity\(\)/],
    ["an entity from JSON", () => everything(world, { entities: { orders: { definition: JSON.parse(JSON.stringify(orders)), path: "/orders" } } }), /defineEntity\(\)/],
    ["an unknown entity setting", () => everything(world, { entities: { orders: { definition: orders, path: "/orders", routes: {} } } }), /unknown setting "routes"/],
    ["a copied read", () => everything(world, { reads: { titled: { ...readOf(orders) } } }), /reads.titled was not made by defineRead/],
    ["a mutation among the reads", () => everything(world, { reads: { titled: mutationOf(orders) } }), /reads.titled was not made by defineRead/],
    ["a read among the mutations", () => everything(world, { mutations: { rename: readOf(orders) } }), /mutations.rename was not made by defineMutation/],
    ["one name twice", () => everything(world, { reads: { orders: readOf(orders) } }), /use the name "orders"/],
    ["one operation twice", () => everything(world, { reads: { a: readOf(orders), b: readOf(orders) } }), /use the route key "titledOrders"/],
    ["two entities of one module", () => everything(world, { entities: { a: { definition: orders, path: "/a" }, b: { definition: ordersWith({ cache: { keyPrefix: "b" } }), path: "/b" } } }), /use the route key "sales.list"/],
    ["two routes that answer the same requests", () => everything(world, { reads: { titled: readOf(orders, {}, { path: "/orders/{title}" }) } }), /"orders.detail" and "titled" both answer GET \/orders\/:title/],
    ["a missing idempotency store", () => everything(world, { runtime: { ...world.runtime, adapterDeps: { ...world.runtime.adapterDeps, createIdempotencyPort: undefined } } }), /no idempotency store/],
    ["a missing idempotency store, for a mutation", () => createApplication({ runtime: { ...world.runtime, adapterDeps: { ...world.runtime.adapterDeps, createIdempotencyPort: undefined } } as never, mutations: { rename: mutationOf(orders) } }), /Mutation "renameOrder" is idempotent/],
    ["a missing rate-limit store", () => createApplication({ runtime: { ...world.runtime, adapterDeps: { ...world.runtime.adapterDeps, getRateLimitStore: undefined } } as never, reads: { titled: readOf(orders, { rateLimit: LIMIT }, { rateLimited: true }) } }), /no rate-limit store/],
    ["no resolver for the scope", () => everything(world, { runtime: { ...world.runtime, requestNormalization: { ...world.runtime.requestNormalization, resolverBindings: new Map() } } }), /no scope resolver of the runtime resolves one/],
  ]
  it.each(refusals)("refuses %s", (_name, build, message) => { expect(build).toThrow(message) })

  it("accepts a mutation without a key on a runtime without an idempotency store", () => {
    expect(() => createApplication({ runtime: { ...world.runtime, adapterDeps: { ...world.runtime.adapterDeps, createIdempotencyPort: undefined } } as never, mutations: { rename: mutationOf(orders, {}, {}, "forbidden") } })).not.toThrow()
  })

  it("passes the settings of one entity to that entity", async () => {
    const { handle, routes } = everything(world, { entities: { orders: { definition: ordersWith({ publicRead, rateLimit: { list: LIMIT } }), path: "/orders", publicRoutes: ["list"], pagination: { maxOffset: 1 }, update: { protectedFields: ["title"] } } }, reads: {}, mutations: {} })
    expect(routes[0].binding.exposure).toBe("public")
    expect((await handle(send("GET", "/orders", { user: undefined }))).status).toBe(200)
    expect((await handle(send("PATCH", "/orders/1", { body: { title: "x" }, version: 1 }))).status).toBeGreaterThanOrEqual(400)
    expect(world.rows().get("1")!.title).toBe("a")
  })

  it("gives the runtime's defaults to every entity, below the entity's own, and shows them in the document", async () => {
    const defaults = { rateLimit: { list: { ...LIMIT, max: 1 } }, pagination: { pageSize: 1, maxPageSize: 2 } }
    const build = (entity: object) => everything(world, { runtime: { ...world.runtime, defaults }, entities: { orders: { path: "/orders", ...entity } }, reads: {}, mutations: {} })
    const application = build({ definition: orders })
    const owning = build({ definition: ordersWith({ rateLimit: { list: { ...LIMIT, max: 50 } }, pagination: { strategy: "offset", pageSize: 2 } }), pagination: { maxPageSize: 3 } })
    const list = application.openapi.paths["/orders"].get, own = owning.openapi.paths["/orders"].get
    const size = (operation: any) => operation.parameters.find((parameter: any) => parameter.name === "pageSize").schema
    expect(size(list)).toMatchObject({ default: 1, maximum: 2 })
    expect(size(own)).toMatchObject({ default: 2, maximum: 3 })
    expect(Object.keys(list.responses)).toContain("429")
    expect((await application.handle(send("GET", "/orders"))).status).toBe(200)
    expect((await application.handle(send("GET", "/orders"))).status).toBe(429)
    for (const status of [200, 200]) expect((await owning.handle(send("GET", "/orders?pageSize=3"))).status).toBe(status)
    expect((await owning.handle(send("GET", "/orders?pageSize=4"))).status).toBe(400)
  })

  it("checks the runtime's defaults at startup, also when no entity would use them", () => {
    const start = (defaults: object, over: Over = {}) => () => createApplication({ runtime: { ...world.runtime, defaults }, mutations: { rename: mutationOf(orders) }, ...over } as never)
    expect(start({ cache: { ttlMs: 5 } })).not.toThrow()
    expect(start({ caches: {} })).toThrow(/Runtime defaults has the unknown setting "caches"/)
    expect(start({ pagination: { pageSize: 101 } })).toThrow(/defaults\.pagination\.pageSize must be a whole number from 1 to 100/)
  })

  it("refuses an atomic default limit without a store, and accepts a best-effort one", () => {
    const start = (consistency: string) => () => everything(world, { runtime: { ...world.runtime, defaults: { rateLimit: { list: { ...LIMIT, consistency } } }, adapterDeps: { ...world.runtime.adapterDeps, getRateLimitStore: undefined } } })
    expect(start("atomic")).toThrow(/route list declares an atomic rate limit, but the runtime has no rate-limit store.*Fix:/)
    expect(start("best-effort")).not.toThrow()
  })

  it("holds one entity to its own page limits, and shows its protected fields and examples in the document", async () => {
    const limited = everything(world, { entities: { orders: { definition: orders, path: "/orders", pagination: { maxOffset: 1 }, update: { protectedFields: ["title"] }, examples: { record: { example: { id: "example-1", tenantId: "t1", owner: "alice", title: "x", version: 1 } } } } } })
    const page = "/orders?page=2&pageSize=2"
    expect((await limited.handle(send("GET", page))).status).toBe(400)
    expect((await everything(world).handle(send("GET", page))).status).toBe(200)
    expect(JSON.stringify(limited.openapi)).toContain("example-1")
    const patch = (application: any) => Object.keys(application.openapi.components.schemas.OrderUpdateInput.properties)
    expect(patch(everything(world))).toContain("title")
    expect(patch(limited)).not.toContain("title")
  })

  it("uses the named scope resolver for every route when several fit", () => {
    const { requestNormalization } = world.runtime
    const [tenant] = [...requestNormalization.resolverBindings.values()]
    const runtime = { ...world.runtime, requestNormalization: { ...requestNormalization, resolverBindings: new Map([["tenant", tenant], ["other", { ...tenant, key: "other" }]]) } }
    expect(() => everything(world, { runtime })).toThrow("can all resolve one")
    const { routes } = everything(world, { runtime, scopeResolvers: { tenant: "other" } })
    expect(routes).toHaveLength(7)
    for (const { binding } of routes) expect(binding.scopeResolution.resolverKey).toBe("other")
  })
})

describe("the request handler of an application", () => {
  it("answers each route, and a wrong path or method in the error format of the framework", async () => {
    const { handle } = everything(world)
    expect(await (await handle(send("GET", "/orders/titled/a"))).json()).toEqual({ items: [{ id: "1", title: "a", version: 1 }] })
    const missing = await handle(send("GET", "/nope"))
    expect([missing.status, await missing.json()]).toEqual([404, { error: "Not found", code: "NOT_FOUND" }])
    expect(missing.headers.get("x-request-id")).toBeTruthy()
    const method = await handle(send("PUT", "/orders/1"))
    expect([method.status, method.headers.get("allow"), await method.json()]).toEqual([405, "GET, HEAD, PATCH, DELETE", { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }])
  })

  it("answers HEAD as GET without a body", async () => {
    const response = await everything(world).handle(send("HEAD", "/orders/1"))
    expect([response.status, await response.text()]).toEqual([200, ""])
  })
})

describe("level 1 and level 2", () => {
  /** The same requests against one wiring, with all that is left behind. */
  async function run(level: 1 | 2) {
    const settings = { rateLimit: LIMIT, quota: { name: "big" }, flag: { key: "on" } }
    const contract = { rateLimited: true, errors: { 404: ["NOT_FOUND"] } }
    const signals: unknown[] = []
    const inner = createInMemoryLiveBus()
    const here = applicationWorld({ bus: { ...inner, publish: async (...message) => { signals.push(message); return inner.publish(...message) } } })
    const audited = ordersWith({ ...settings, rateLimit: { list: LIMIT, create: LIMIT }, audit: { resource: "orders" } })
    const read = readOf(audited, { ...settings, audit: { resource: "orders" } }, contract), mutation = mutationOf(audited, settings, contract)
    const cleared: string[] = [], counted: string[] = []
    const advance = here.cache.advanceTagGeneration!.bind(here.cache)
    here.cache.advanceTagGeneration = async (tag) => { cleared.push(tag); return advance(tag) }
    const increment = InMemoryRateLimitStore.prototype.incrementAtomically.bind(here.limits)
    here.limits.incrementAtomically = async (...args) => { counted.push(args[0]); return increment(...args) }

    const answer = level === 1
      ? createApplication({ runtime: here.runtime, entities: { orders: { definition: audited, path: "/orders" } }, reads: { titled: read }, mutations: { rename: mutation } }).handle
      : (() => {
          const crud = CRUD(audited, { ...bindEntity(here.runtime, audited, { path: "/orders" }), resources: [audited] })
          const titled = createReadHandler(bindRoute(here.runtime, read), read), rename = createMutationHandler(bindRoute(here.runtime, mutation), mutation)
          return (request: Request) => {
            const [, , second, third] = new URL(request.url).pathname.split("/")
            if (second === "titled") return titled(request, { params: Promise.resolve({ title: third! }) })
            if (third === "rename") return rename(request, { params: Promise.resolve({ id: second! }) })
            return second === undefined ? crud.list(request) : crud.detail(request, { id: second })
          }
        })()
    const answers: unknown[] = []
    for (const [name, request] of [
      ["read", send("GET", "/orders/titled/a")], ["cached read", send("GET", "/orders/titled/a")], ["list", send("GET", "/orders")], ["detail", send("GET", "/orders/1")],
      ["write", send("POST", "/orders/1/rename", { body: { title: "new" }, key: "p-1" })], ["replay", send("POST", "/orders/1/rename", { body: { title: "new" }, key: "p-1" })],
      ["read again", send("GET", "/orders/titled/a")], ["list again", send("GET", "/orders")], ["another key", send("POST", "/orders/1/rename", { body: { title: "x".repeat(30) }, key: "p-2" })],
      ["no session", send("GET", "/orders/titled/a", { user: undefined })], ["no permission", send("POST", "/orders/1/rename", { user: "carol", body: { title: "n" }, key: "p-3" })], ["other tenant", send("GET", "/orders/1", { user: "eve" })],
    ] as const) {
      request.headers.set("x-request-id", "r-1")
      const response = await answer(request)
      answers.push([name, response.status, [...response.headers].filter(([header]) => !["x-request-id", "x-correlation-id"].includes(header)), await response.text()])
    }
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    const facts = here.audits.map((record) => { const { id: _id, timestamp: _at, createdAt: _made, occurredAt: _when, operationId: _operation, requestId: _request, correlationId: _correlation, ...rest } = record; return rest })
    const used = (await here.quota.inspect("big", { scope: { kind: "tenant", tenantId: "t1" } } as never)).used
    return { answers, facts, cleared, signals: signals.map((message) => JSON.stringify(message)), counted, used, rows: [...here.rows()] }
  }

  it("give the same bytes, audit records, cache clearing, live signals and counters", async () => {
    const [one, two] = [await run(1), await run(2)]
    expect(one.answers.map((answer) => (answer as unknown[])[1])).toEqual([200, 200, 200, 200, 202, 202, 200, 200, 400, 401, 403, 404])
    expect(one.facts.length).toBeGreaterThan(3)
    expect(one.cleared.length).toBeGreaterThan(0)
    expect(one.signals.length).toBeGreaterThan(0)
    // Only the random id of each request differs.
    const comparable = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(/"requestId":"[0-9a-f-]{36}"/g, '"requestId":"r"')) as unknown
    expect(comparable(one)).toEqual(comparable(two))
  })
})
