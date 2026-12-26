import { beforeEach, describe, expect, it } from "vitest"
import { CancelledError, UnavailableError } from "@xonava/core/domain"
import type { QuotaPort } from "@xonava/core/quota"
import { createApplication } from "../createApplication"
import { applicationWorld, LIMIT, mutationOf, ordersWith, publicRead, readOf, send, steps, type ApplicationWorld } from "./applicationFixture"

type Over = Record<string, unknown>
interface Kind { readonly name: string; readonly write: boolean; readonly open?: boolean; readonly request: (options?: Parameters<typeof send>[2]) => Request }

const KINDS: readonly Kind[] = [
  { name: "list", write: false, request: (options) => send("GET", "/orders", options) },
  { name: "detail", write: false, request: (options) => send("GET", "/orders/1", options) },
  { name: "create", write: true, request: (options) => send("POST", "/orders", { body: { owner: "alice", title: "n" }, ...options }) },
  { name: "update", write: true, request: (options) => send("PATCH", "/orders/1", { body: { title: "n" }, version: 1, ...options }) },
  { name: "delete", write: true, request: (options) => send("DELETE", "/orders/1", { version: 1, ...options }) },
  { name: "public list", write: false, open: true, request: (options) => send("GET", "/catalog", { user: undefined, ...options }) },
  { name: "read", write: false, request: (options) => send("GET", "/orders/titled/a", options) },
  { name: "mutation", write: true, request: (options) => send("POST", "/orders/1/rename", { body: { title: "n" }, ...options }) },
  { name: "mutation with a derived key", write: true, request: (options) => send("POST", "/orders/1/derived", { body: { title: "n" }, key: null, ...options }) },
  { name: "mutation without a key", write: true, request: (options) => send("POST", "/orders/1/plain", { body: { title: "n" }, key: null, ...options }) },
]

const ALL = ["list", "detail", "create", "update", "delete"]
/** One application with a route of every kind, all under the same gates. */
function everyKind(world: ApplicationWorld, gates: Over = { flag: { key: "on" }, quota: { name: "big" }, rateLimit: LIMIT }) {
  const { rateLimit, ...entityGates } = gates
  const perRoute = rateLimit ? { rateLimit: Object.fromEntries(ALL.map((route) => [route, rateLimit])) } : {}
  const orders = ordersWith({ ...entityGates, ...perRoute })
  const catalog = ordersWith({ ...entityGates, moduleKey: "sales", routes: { list: true, detail: false, create: false, update: false, delete: false }, cache: { keyPrefix: "catalog" }, publicRead, rateLimit: { list: LIMIT } })
  const limited = { rateLimited: Boolean(rateLimit ?? gates.quota), errors: { 404: ["NOT_FOUND"] } }
  return {
    // Two entities of one module cannot live in one application, so the public one has its own.
    main: createApplication({ runtime: world.runtime, entities: { orders: { definition: orders, path: "/orders" } }, reads: { titled: readOf(orders, gates, limited) }, mutations: {
      rename: mutationOf(orders, gates, limited),
      derived: mutationOf(orders, gates, { ...limited, operationId: "derived", path: "/orders/{id}/derived" }, "derived"),
      plain: mutationOf(orders, gates, { ...limited, operationId: "plain", path: "/orders/{id}/plain" }, "forbidden"),
    } }),
    open: createApplication({ runtime: world.runtime, entities: { catalog: { definition: catalog, path: "/catalog", publicRoutes: ["list"] } } }),
  }
}
const handlerOf = (world: ApplicationWorld, kind: Kind, gates?: Over) => { const apps = everyKind(world, gates); return (kind.open ? apps.open : apps.main).handle }
const once = () => [...new Set(steps)]
const order = (kind: Kind) => ["session", ...(kind.write ? ["csrf"] : []), ...(kind.open ? [] : ["permission"]), "flag", "rate limit", "quota"].filter((step) => !kind.open || step !== "session")
const until = (kind: Kind, last: string) => order(kind).slice(0, order(kind).indexOf(last) + 1)

let world: ApplicationWorld
beforeEach(() => { world = applicationWorld() })

for (const kind of KINDS) {
  describe(`admission of ${kind.name}`, () => {
    const status = async (gates?: Over, options?: Parameters<typeof send>[2]) => (await handlerOf(world, kind, gates)(kind.request(options))).status

    it("asks in the one order", async () => {
      const response = await handlerOf(world, kind)(kind.request())
      expect(response.status, await response.clone().text()).toBeLessThan(300)
      expect(once()).toEqual(order(kind))
    })

    it.skipIf(kind.open)("refuses a caller without a session first", async () => {
      expect(await status(undefined, { user: undefined })).toBe(401)
      expect(once()).toEqual(["session"])
    })

    it.skipIf(!kind.write)("then a failed CSRF check", async () => {
      world.state.csrf = false
      expect(await status()).toBe(401)
      expect(once()).toEqual(until(kind, "csrf"))
    })

    it.skipIf(kind.open)("then a caller without permission", async () => {
      world.state.denied = true
      expect(await status()).toBe(403)
      expect(once()).toEqual(until(kind, "permission"))
      steps.length = 0
      world.state.denied = false
      // Carol has a session and a verified bundle whose policies allow nothing.
      expect(await status(undefined, { user: "carol" })).toBe(403)
      expect(once()).toEqual(until(kind, "permission"))
    })

    it("then a flag that is off, then the rate limit, then the quota", async () => {
      const gates = { flag: { key: "off" }, quota: { name: "big" }, rateLimit: LIMIT }
      expect(await status(gates)).toBe(404)
      expect(once()).toEqual(until(kind, "flag"))
      steps.length = 0
      const limited = handlerOf(world, kind, { flag: { key: "on" }, quota: { name: "big" }, rateLimit: { ...LIMIT, max: 1 } })
      if (!kind.open) {
        await limited(kind.request())
        steps.length = 0
        expect((await limited(kind.request())).status).toBe(429)
        expect(once()).toEqual(until(kind, "rate limit"))
      }
    })

    it("refuses when the quota is used up, before any work", async () => {
      const before = JSON.stringify([...world.rows()])
      const response = await handlerOf(world, kind, { quota: { name: "calls", amount: 4 } })(kind.request())
      expect(response.status).toBe(429)
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0)
      expect(await response.json()).toMatchObject({ code: "RATE_LIMIT_EXCEEDED" })
      expect(JSON.stringify([...world.rows()])).toBe(before)
    })

    it("treats only true as on, and follows the declared status and failure mode", async () => {
      world.state.flags = { on: true, text: "true", one: 1, off: false }
      for (const key of ["text", "one", "off", "missing"]) expect(await status({ flag: { key } }), key).toBe(404)
      expect(await status({ flag: { key: "off", offStatus: 403 } })).toBe(403)
      world.state.flagError = new UnavailableError("the flag service is down")
      expect(await status({ flag: { key: "on" } })).toBe(404)
      expect(await status({ flag: { key: "on", offStatus: 403 } })).toBe(403)
      expect(await status({ flag: { key: "on", failureMode: "fail-open" } })).toBeLessThan(300)
      // Fail-open is about a flag that cannot be read, not about a caller that gave up.
      world.state.flagError = new CancelledError("gone")
      expect(await status({ flag: { key: "on", failureMode: "fail-open" } })).toBe(503)
    })
  })
}

describe("the flag of a route", () => {
  it("answers an off route as a path nobody serves", async () => {
    const { main } = everyKind(world, { flag: { key: "off" } })
    const [off, unknown] = await Promise.all([main.handle(send("GET", "/orders/1")), main.handle(send("GET", "/nothing/here/at/all"))])
    expect([off.status, await off.text()]).toEqual([unknown.status, await unknown.text()])
  })

  it("sends the flag service the tenant and the acting principal of the request", async () => {
    const asked: unknown[] = []
    const { runtime } = applicationWorld({ runtime: { featureFlags: { evaluate: async (key: string, context: unknown) => { asked.push(context); return { key, value: true, reason: "STATIC", evaluatedAt: new Date() } } } } })
    const orders = ordersWith({ flag: { list: { key: "on" } } })
    const { handle } = createApplication({ runtime, entities: { orders: { definition: orders, path: "/orders" } } })
    expect((await handle(send("GET", "/orders", { user: "eve" }))).status).toBe(200)
    expect(asked).toEqual([expect.objectContaining({ scope: { kind: "tenant", tenantId: "t2" }, principal: expect.objectContaining({ id: "eve" }) })])
    // Only the named route has a flag.
    await handle(send("GET", "/orders/3", { user: "eve" }))
    expect(asked).toHaveLength(1)
  })
})

describe("what a request costs", () => {
  const units = async (per: "tenant" | "principal" = "tenant") => (await world.quota.inspect("calls", { scope: { kind: "tenant", tenantId: "t1" }, ...(per === "principal" ? { principal: { id: "alice", kind: "human" } } : {}) } as never)).used
  const quota = (over: Over = {}) => ({ quota: { name: "calls", ...over } })
  const app = (gates: Over, mode: "required" | "derived" | "forbidden" = "required", fail?: () => void) => {
    const orders = ordersWith(gates)
    return createApplication({ runtime: world.runtime, entities: { orders: { definition: orders, path: "/orders" } }, reads: { titled: readOf(orders, gates, { rateLimited: true }) }, mutations: { rename: mutationOf(orders, gates, { rateLimited: true }, mode, fail) } }).handle
  }
  const rename = (key: string | null, title = "n", user = "alice") => send("POST", "/orders/1/rename", { body: { title }, key, user })

  it("counts a retry with the same key once, and each new key", async () => {
    const handle = app(quota())
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await handle(rename("k-1"))).status).toBe(202)
    expect(await units()).toBe(1)
    await handle(rename("k-2"))
    expect(await units()).toBe(2)
  })

  it("counts a retry of a generated write once", async () => {
    const handle = app(quota())
    for (let attempt = 0; attempt < 3; attempt += 1) expect((await handle(send("POST", "/orders", { body: { owner: "alice", title: "n" }, key: "c-1" }))).status).toBe(201)
    expect(await units()).toBe(1)
  })

  it("counts a derived key once", async () => {
    const handle = app(quota(), "derived")
    for (let attempt = 0; attempt < 3; attempt += 1) expect((await handle(rename(null))).status).toBe(202)
    expect(await units()).toBe(1)
    await handle(rename(null, "other"))
    expect(await units()).toBe(2)
  })

  it("counts every request without a key, and every read, a cached one too", async () => {
    const plain = app(quota(), "forbidden")
    await plain(rename(null)); await plain(rename(null))
    expect(await units()).toBe(2)
    await plain(send("GET", "/orders/titled/n"))
    expect(await units()).toBe(3)
    expect((await plain(send("GET", "/orders/titled/n"))).status).toBe(429)
  })

  it("does not take another caller's or another route's key for a retry", async () => {
    const handle = app(quota())
    await handle(rename("same")); await handle(rename("same", "n", "bob"))
    expect(await units()).toBe(2)
    await handle(send("DELETE", "/orders/2", { version: 1, key: "same" }))
    expect(await units()).toBe(3)
  })

  it("keeps the unit of a request that failed after it was counted, and charges its retry nothing", async () => {
    let failures = 2
    const handle = app(quota(), "required", () => { if (failures-- > 0) throw new Error("down") })
    expect([(await handle(rename("k"))).status, (await handle(rename("k"))).status, (await handle(rename("k"))).status]).toEqual([500, 500, 202])
    expect(await units()).toBe(1)
  })

  it("charges nothing for what is refused before it: no session, no permission, a missing key", async () => {
    const handle = app(quota())
    await handle(send("POST", "/orders/1/rename", { user: undefined, body: { title: "n" } }))
    await handle(rename("k", "n", "carol"))
    expect((await handle(rename(null))).status).toBe(400)
    expect(await units()).toBe(0)
  })

  it("charges a wrong body when the client owns the key, and not when the key is derived from the body", async () => {
    const wrong = () => send("POST", "/orders/1/rename", { body: { title: 1 }, key: "w" })
    expect((await app(quota())(wrong())).status).toBe(400)
    expect(await units()).toBe(1)
    expect((await app(quota(), "derived")(send("POST", "/orders/1/rename", { body: { title: 1 }, key: null }))).status).toBe(400)
    expect(await units()).toBe(1)
  })

  it("lets a refused request through once there is room again, with the same key", async () => {
    const handle = app(quota({ amount: 2 }))
    await handle(rename("a"))
    expect((await handle(rename("b"))).status).toBe(429)
    expect(await units()).toBe(2)
    world.state.now += 1_000
    expect((await handle(rename("b"))).status).toBe(202)
  })

  it("counts each principal alone when it says so", async () => {
    const handle = app(quota({ per: "principal", amount: 3 }))
    expect((await handle(send("GET", "/orders"))).status).toBe(200)
    expect((await handle(send("GET", "/orders"))).status).toBe(429)
    expect((await handle(send("GET", "/orders", { user: "bob" }))).status).toBe(200)
    expect([await units(), await units("principal")]).toEqual([0, 3])
  })

  it("refuses when the quota cannot be counted", async () => {
    const down: QuotaPort = { consume: () => Promise.reject(new Error("no database")), inspect: () => Promise.reject(new Error("no database")), release: () => Promise.reject(new Error("no database")) }
    world = applicationWorld({ quotaPort: () => down })
    const before = JSON.stringify([...world.rows()])
    expect((await app(quota())(rename("k"))).status).toBeGreaterThanOrEqual(500)
    expect(JSON.stringify([...world.rows()])).toBe(before)
  })
})

describe("a gate without its service", () => {
  const build = (runtime: Over, gates: Over, extra: Over = {}) => () => {
    const { runtime: base } = applicationWorld({ runtime })
    const orders = ordersWith({ ...gates, ...extra })
    return createApplication({ runtime: base, entities: { orders: { definition: orders, path: "/orders" } } })
  }
  it("is refused at startup, on an entity, a read and a mutation", () => {
    expect(build({ featureFlags: undefined }, { flag: { key: "a" } })).toThrow('Entity "Order" route list declares the flag "a", but the runtime has no featureFlags')
    expect(build({ quota: undefined }, { quota: { create: { name: "calls" } } })).toThrow('Entity "Order" route create declares the quota "calls", but the runtime has no quota')
    expect(build({}, { quota: { name: "toString" } })).toThrow('uses the quota "toString", which the runtime\'s quota does not declare')
    const orders = ordersWith()
    const { runtime } = applicationWorld({ runtime: { featureFlags: undefined, quota: undefined } })
    expect(() => createApplication({ runtime, reads: { titled: readOf(orders, { flag: { key: "a", offStatus: 403 } }) } })).toThrow('Read "titledOrders" declares the flag "a"')
    expect(() => createApplication({ runtime, mutations: { rename: mutationOf(orders, { quota: { name: "calls" } }, { rateLimited: true }) } })).toThrow('Mutation "renameOrder" declares the quota "calls"')
  })
  it("asks for no service for a route that is off", () => {
    expect(build({ quota: undefined }, { quota: { create: { name: "calls" } } }, { routes: { create: false } })).not.toThrow()
  })
  it("refuses a quota for each principal on a public route, where all callers are one", () => {
    const { runtime } = applicationWorld()
    const catalog = ordersWith({ routes: { list: true, detail: false, create: false, update: false, delete: false }, publicRead, rateLimit: { list: LIMIT }, quota: { name: "calls", per: "principal" } })
    expect(() => createApplication({ runtime, entities: { catalog: { definition: catalog, path: "/catalog", publicRoutes: ["list"] } } })).toThrow("every anonymous caller is the same principal")
  })
})
