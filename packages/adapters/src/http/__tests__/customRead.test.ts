import { beforeEach, describe, expect, it, vi } from "vitest"
import { bindAbacSecurityDigest, NotFoundError } from "@xonava/core/domain"
import { createSchemaGuard } from "@xonava/core/bootstrap"
import { defineEntity } from "@xonava/core/entity"
import { selectReadSource } from "@xonava/core/persistence"
import { InMemoryRateLimitStore } from "../../cache"
import { contractSchema as s } from "../../openapi/contractSchema"
import { createFrameworkReadHandler } from "../createFrameworkReadHandler"
import type { CrudRuntime } from "../crud"
import { invalidateEntityCache } from "../entityLive"
import { loads, orderContract, orderRead, orderRecord, reported, request, withRoute } from "./customReadFixture"
import { liveWorld, orderEntity, orderInput } from "./liveQueryFixture"

type World = ReturnType<typeof liveWorld>
let world: World
beforeEach(() => {
  world = liveWorld()
  world.seed({ id: "1", title: "a" }, { id: "2", title: "b", owner: "dan" }, { id: "3", tenantId: "t2", title: "a", owner: "eve" })
  loads.count = 0
  reported.length = 0
})

/** The handler of one declaration, in the tenant of each user, with a changed runtime when a test needs one. */
function reader(over: Record<string, unknown> = {}, change: (runtime: CrudRuntime) => CrudRuntime = (runtime) => runtime) {
  const read = orderRead(over)
  const handlers = Object.fromEntries(["t1", "t2"].map((tenant) => [tenant, createFrameworkReadHandler(change(withRoute(world.apps[tenant]!.runtime, "titled")), read)]))
  return async (user: string | undefined, query = "", headers: Record<string, string> = {}, params?: Record<string, unknown>) => {
    const response = await handlers[world.tenantOf(user ?? "")]!(request(`/custom/titled${query}`, { ...(user ? { cookie: `user=${user}` } : {}), ...headers }), params ? { params: Promise.resolve(params) } : undefined)
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> & { items?: Record<string, unknown>[] } }
  }
}
const withDeps = (over: Record<string, unknown>) => (runtime: CrudRuntime): CrudRuntime => ({ ...runtime, adapterDeps: { ...runtime.adapterDeps, ...over } })
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, tenantId: "t1", owner: "alice", title: "x", version: 1, ...over })
const loaded = (value: unknown, over: Record<string, unknown> = {}) => reader({ cache: undefined, load: () => Promise.resolve(value), ...over })
const reason = () => reported.at(-1)?.message ?? ""

describe("a custom read", () => {
  it("answers only what the output declares, for the rows and tenant of the caller", async () => {
    const get = reader()
    expect((await get("alice")).body).toEqual({ items: [{ id: "1", owner: "alice", title: "a" }, { id: "2", owner: "dan", title: "b" }], count: 2 })
    expect((await get("dan")).body).toEqual({ items: [{ id: "2", owner: "dan", title: "b" }], count: 1 })
    expect((await get("eve")).body).toEqual({ items: [{ id: "3", owner: "eve", title: "a" }], count: 1 })
    expect((await get("alice", "?title=a")).body.count).toBe(1)
  })

  it("carries the request ids and is never stored by a browser or proxy", async () => {
    const { headers } = await reader()("alice", "", { "x-correlation-id": "c-1" })
    expect([headers.get("cache-control"), headers.get("x-correlation-id")]).toEqual(["no-store", "c-1"])
    expect(headers.get("x-request-id")).toMatch(/.{8,}/)
  })

  it("answers the status of the contract", async () => {
    expect((await reader({ contract: orderContract({ successStatus: 202 }) })("alice")).status).toBe(202)
  })

  it("refuses, before load runs, bad input, no session, no permission and no bundle", async () => {
    const get = reader({ cache: undefined })
    expect((await get("alice", `?title=${"x".repeat(41)}`)).status).toBe(400)
    expect((await get("alice", "?title=a&title=b")).status).toBe(400)
    for (const query of ["?titel=a", "?title=a&page=2", "?constructor=1"]) expect((await get("alice", query)).status).toBe(400)
    expect((await get(undefined)).status).toBe(401)
    expect((await get("carol")).status).toBe(403)
    expect((await reader({ cache: undefined }, withDeps({ resolveAbacBundle: async () => null }))("alice")).status).toBe(403)
    expect((await reader({ cache: undefined, skipCapabilityCheck: undefined, customCapabilityKey: "orders.report" })("alice")).status).toBe(403)
    expect(loads.count).toBe(0)
  })

  it("refuses a forged bundle", async () => {
    const forged = { cacheScopeKey: "k", mode: "platform", moduleKey: "sales", context: {}, defaultEffect: "allow", policies: [], fieldCatalog: {}, securityDigest: "d" }
    expect((await reader({}, withDeps({ resolveAbacBundle: async () => forged }))("alice")).status).toBeGreaterThanOrEqual(400)
    expect(loads.count).toBe(0)
  })

  it("asks the returned entity's own module for permission too", async () => {
    const asked: string[] = []
    const { resolveAbacBundle } = world.apps.t1!.runtime.adapterDeps
    const get = reader({ moduleKey: "reports", cache: undefined }, withDeps({
      resolveAbacBundle: async (args: { moduleKey: string; context: { identity: { actor: { id: string } } } }) => {
        asked.push(args.moduleKey)
        if (args.moduleKey === "sales") return args.context.identity.actor.id === "bob" ? null : resolveAbacBundle(args as never)
        return bindAbacSecurityDigest({ cacheScopeKey: "r", mode: "platform", moduleKey: "reports", context: {}, defaultEffect: "deny", fieldCatalog: {}, policies: [{
          source: { policyId: "p", scopeType: "platform_default" }, moduleKey: "reports", effect: "allow", priority: 1,
          payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } }, compiledConditions: { kind: "literal", value: true },
        }] } as never)
      },
    }))
    expect((await get("dan")).body.count).toBe(1)
    expect(new Set(asked)).toEqual(new Set(["reports", "sales"]))
    expect((await get("bob")).status).toBe(403)
  })

  it("gives load the typed path parameters and passes its own refusals through", async () => {
    const contract = orderContract({ path: "/custom/{rank}", params: { rank: s.integer({ minimum: 1 }) }, output: s.object({ rank: s.integer() }) })
    const get = reader(
      { contract, returns: "plain", cache: undefined, load: async ({ input }: { input: { params: { rank: number } } }) => { if (input.params.rank === 9) throw new NotFoundError("No such rank"); return { rank: input.params.rank + 1 } } },
      (runtime) => withRoute(runtime, "titled", { pathTemplate: "/custom/:rank" }),
    )
    expect((await get("alice", "", {}, { rank: "4" })).body).toEqual({ rank: 5 })
    for (const params of [{ rank: "0" }, { rank: "four" }, { rank: 4 }, {}, undefined]) expect((await get("alice", "", {}, params)).status).toBe(400)
    expect((await get("alice", "", {}, { rank: "9" })).status).toBe(404)
  })

  it("gives load a tenant-scoped, read-only persistence, a signal and an authorizer", async () => {
    let given: Record<string, any> = {}
    const get = reader({ returns: "plain", cache: undefined, contract: orderContract({ output: s.object({ ids: s.array(s.string()) }) }), load: async (args: never) => {
      given = args
      const { rows } = await given.persistence.repository(orderEntity.entity).findMany({})
      return { ids: rows.map(({ id }: { id: string }) => id) }
    } })
    expect((await get("eve")).body).toEqual({ ids: ["3"] })
    expect(given.signal).toBeInstanceOf(AbortSignal)
    expect(given.authorizer.canRecordAction("read", row("3"))).toBe(true)
    expect(given.context.identity.actor.id).toBe("eve")
    expect("readScope" in given).toBe(false)
    expect("consistency" in given).toBe(false)
    const repository = given.persistence.repository(orderEntity.entity)
    expect(() => repository.insert(row("9"))).toThrow()
    await expect((async () => given.persistence.runInTransaction((inner: any) => inner.repository(orderEntity.entity).insert(row("9"))))()).rejects.toThrow()
    expect(world.rows().has("9")).toBe(false)
  })

  it("waits for the schema check of the runtime", async () => {
    const get = reader({}, (runtime) => ({ ...runtime, schemaGuard: createSchemaGuard({ check: async () => { throw new Error("the database is behind") } }) }))
    await expect(get("alice")).rejects.toThrow("the database is behind")
    expect(loads.count).toBe(0)
  })
})

describe("the answer of a custom read", () => {
  it("takes a list up to the limit and refuses one item more, wherever the list is", async () => {
    const items = (count: number) => ({ items: Array.from({ length: count }, (_, index) => row(String(index))), count })
    expect((await loaded(items(100))("alice")).status).toBe(200)
    expect((await loaded(items(101))("alice")).status).toBe(500)
    expect(reason()).toMatch(/list of 101 items, more than its limit of 100/)
    expect((await loaded(items(2), { maxRows: 1 })("alice")).status).toBe(500)
    expect((await loaded({ ...items(1), more: [[1, 2]] }, { maxRows: 1 })("alice")).status).toBe(500)
    expect((await loaded({ ...items(1), more: { deep: [1, 2] } }, { maxRows: 1 })("alice")).status).toBe(500)
  })

  it.each([
    ["nothing", undefined, /load returned nothing/],
    ["a row without a column a rule may need", { items: [{ id: "1", title: "x" }], count: 1 }, /without its field "tenantId"/],
    ["something that is not a record", { items: ["1"], count: 1 }, /not a record/],
    ["a record of another tenant", { items: [row("3", { tenantId: "t2" })], count: 1 }, /caller may not read.*readScope/],
    ["an answer without a declared property", { items: [row("1")] }, /does not match its contract at \$/],
    ["a property of the wrong type", { items: [row("1")], count: "1" }, /at \$\.count/],
    ["a record of the wrong shape", { items: [row("1"), row("2", { title: 5 })], count: 2 }, /at \$\.items\[1\]\.title/],
    ["no records at all", { count: 0 }, /does not match its contract/],
    ["an answer that is not an object", "text", /does not match its contract/],
  ])("refuses %s with an error the client does not see", async (_name, value, message) => {
    const answer = await loaded(value)("alice")
    expect(answer.status).toBe(500)
    expect(reason()).toMatch(message)
    expect(JSON.stringify(answer.body)).not.toContain("Fix:")
  })

  it("does not put a value into the error", async () => {
    await loaded({ items: [], count: "wf-1" })("alice")
    expect(reason()).not.toContain("wf-1")
  })

  it("refuses a record outside the caller's row scope", async () => {
    expect((await loaded({ items: [row("1")], count: 1 })("dan")).status).toBe(500)
    expect((await loaded({ items: [row("1", { owner: "dan" })], count: 1 })("dan")).status).toBe(200)
  })

  it("takes the record or the list as the whole answer, a property with one record, and null where the contract does", async () => {
    const whole = { entity: orderEntity, at: "$" }
    const one = { id: "1", owner: "alice", title: "x" }
    expect((await loaded(row("1"), { returns: whole, contract: orderContract({ output: orderRecord }) })("alice")).body).toEqual(one)
    expect((await loaded([row("1")], { returns: whole, contract: orderContract({ output: s.array(orderRecord) }) })("alice")).body).toEqual([one])
    expect((await loaded(null, { returns: whole, contract: orderContract({ output: orderRecord.nullable() }) })("alice")).body).toBeNull()
    expect((await loaded(null, { returns: whole, contract: orderContract({ output: orderRecord }) })("alice")).status).toBe(500)
    expect((await loaded({ order: row("1") }, { returns: { entity: orderEntity, at: "order" }, contract: orderContract({ output: s.object({ order: orderRecord }) }) })("alice")).body).toEqual({ order: one })
    const single = { returns: { entity: orderEntity, at: "order" }, contract: orderContract({ output: s.object({ order: orderRecord }) }) }
    expect((await loaded({ order: row("1", { title: 5 }) }, single)("alice")).status).toBe(500)
    expect(reason()).toMatch(/at \$\.order\.title/)
    expect((await loaded(row("1", { title: 5 }), { returns: whole, contract: orderContract({ output: orderRecord }) })("alice")).status).toBe(500)
    expect(reason()).toMatch(/at \$\.title/)
    expect((await loaded({}, { returns: { entity: orderEntity, at: "order" }, contract: orderContract({ output: s.object({ order: orderRecord.optional() }) }) })("alice")).body).toEqual({})
  })

  it("masks and removes by the field rules before the output is checked, so a hidden required field is no error", async () => {
    const { resolveAbacBundle } = world.apps.t1!.runtime.adapterDeps
    const rules = (read: Record<string, string>) => withDeps({ resolveAbacBundle: async (args: never) => {
      const bundle = (await resolveAbacBundle(args))!
      return bindAbacSecurityDigest({ ...bundle, policies: bundle.policies.map((policy) => ({ ...policy, payload: { ...policy.payload, fieldAccess: { read } } })) } as never)
    } })
    const open = { id: "allow", tenantId: "allow", owner: "allow", title: "allow", version: "allow" }
    expect((await reader({}, rules({ ...open, title: "mask" }))("alice", "?title=a")).body.items).toEqual([{ id: "1", owner: "alice", title: "[REDACTED]" }])
    expect((await reader({}, rules({ ...open, title: "omit" }))("alice", "?title=a")).body.items).toEqual([{ id: "1", owner: "alice" }])
    expect((await reader({}, rules({ id: "allow" }))("alice", "?title=a")).body.items).toEqual([{ id: "1" }])
    // A mask is text, whatever the type of the field.
    const versions = { contract: orderContract({ output: s.object({ items: s.array(s.object({ id: s.string(), version: s.integer() })) }) }) }
    expect((await reader(versions, rules({ ...open, version: "mask" }))("alice", "")).body.items![0]).toEqual({ id: "1", version: "[REDACTED]" })
    // The other fields are still held to the contract.
    const wrong = reader({ cache: undefined, load: () => Promise.resolve({ items: [row("1", { owner: 5 })], count: 1 }) }, rules({ ...open, title: "mask" }))
    expect((await wrong("alice")).status).toBe(500)
  })

  it("keeps a plain answer to its contract, at every depth", async () => {
    const output = s.object({ groups: s.array(s.object({ name: s.string(), members: s.array(s.object({ id: s.string() })) })), at: s.datetime() })
    const value = { groups: [{ name: "g", secret: 1, members: [{ id: "1", secret: 2 }] }], at: new Date("2026-01-01T00:00:00.000Z"), secret: 3 }
    const plain = { returns: "plain", contract: orderContract({ output }) }
    expect((await loaded(value, plain)("alice")).body).toEqual({ groups: [{ name: "g", members: [{ id: "1" }] }], at: "2026-01-01T00:00:00.000Z" })
    expect((await loaded({ ...value, groups: [{ name: "g", members: "none" }] }, plain)("alice")).status).toBe(500)
    expect(reason()).toMatch(/at \$\.groups\[0\]\.members/)
  })

  it("keeps the declared properties of the branch a oneOf value names", async () => {
    const output = s.object({ result: s.oneOf("kind", [s.object({ kind: s.enum(["card"]), last4: s.string() }), s.object({ kind: s.enum(["bank"]), iban: s.string() })]) })
    const plain = { returns: "plain", contract: orderContract({ output }) }
    expect((await loaded({ result: { kind: "bank", iban: "i", last4: "1111" } }, plain)("alice")).body).toEqual({ result: { kind: "bank", iban: "i" } })
    expect((await loaded({ result: { kind: "cash" } }, plain)("alice")).status).toBe(500)
  })
})

describe("the cache of a custom read", () => {
  it("is off when absent", async () => {
    const get = reader({ cache: undefined })
    await get("alice"); await get("alice")
    expect(loads.count).toBe(2)
  })

  it("answers again without load, one entry for each caller and each input", async () => {
    const get = reader()
    const first = await get("alice")
    expect((await get("alice")).body).toEqual(first.body)
    expect(loads.count).toBe(1)
    await get("alice", "?title=a"); await get("alice", "?title=b"); await get("bob"); await get("eve")
    expect(loads.count).toBe(5)
  })

  it("is shared by callers with the same permissions only when declared", async () => {
    const shared = { resolveAbacBundle: async ({ context }: { context: { identity: { actor: { id: string } } } }) => {
      const bundle = await world.apps.t1!.runtime.adapterDeps.resolveAbacBundle({ moduleKey: "sales", context: { ...context, identity: { actor: { id: "alice" } } } } as never)
      return context.identity.actor.id === "dan" ? bindAbacSecurityDigest({ ...bundle, cacheScopeKey: "other" } as never) : bundle
    } }
    const apart = reader({}, withDeps(shared))
    await apart("alice"); await apart("bob")
    expect(loads.count).toBe(2)
    const together = reader({ cache: { reads: [orderEntity], shareAcrossCallers: true } }, withDeps(shared))
    await together("alice"); await together("bob")
    expect(loads.count).toBe(3)
    await together("dan")
    expect(loads.count).toBe(4)
  })

  it("keeps answers apart by the bundle of the returned entity too, not only by the one that admitted the read", async () => {
    let masked = false
    let keyless = false
    const policy = (moduleKey: string, read?: Record<string, string>) => ({
      source: { policyId: "p", scopeType: "platform_default" }, moduleKey, effect: "allow", priority: 1, compiledConditions: { kind: "literal", value: true },
      payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }, ...(read ? { fieldAccess: { read } } : {}) },
    })
    const get = reader({ moduleKey: "reports", cache: { reads: [orderEntity], shareAcrossCallers: true } }, withDeps({ resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => bindAbacSecurityDigest({
      ...(keyless && moduleKey === "sales" ? {} : { cacheScopeKey: "k" }), mode: "platform", moduleKey, context: {}, defaultEffect: "deny", fieldCatalog: {},
      policies: [policy(moduleKey, moduleKey === "sales" && masked ? { id: "allow", title: "mask" } : undefined)],
    } as never) }))
    expect((await get("alice")).body.items![0]!.title).toBe("a")
    masked = true
    expect((await get("alice")).body.items![0]).toEqual({ id: "1", title: "[REDACTED]" })
    expect((await get("alice")).body.items![0]).toEqual({ id: "1", title: "[REDACTED]" })
    expect(loads.count).toBe(2)
    keyless = true
    await get("alice"); await get("alice")
    expect(loads.count).toBe(4)
  })

  it("reads live when the bundle names no cache scope key", async () => {
    for (const cacheScopeKey of [undefined, " "]) {
      loads.count = 0
      const { resolveAbacBundle } = world.apps.t1!.runtime.adapterDeps
      const get = reader({}, withDeps({ resolveAbacBundle: async (args: never) => { const { cacheScopeKey: _, ...bundle } = (await resolveAbacBundle(args))!; return bindAbacSecurityDigest({ ...bundle, ...(cacheScopeKey === undefined ? {} : { cacheScopeKey }) } as never) } }))
      await get("alice"); await get("alice")
      expect(loads.count).toBe(2)
    }
  })

  it("is cleared by every generated write and by invalidateEntityCache, in that tenant only", async () => {
    const get = reader()
    const titles = async () => (await get("alice")).body.items!.map(({ title }) => title)
    await get("eve")
    expect(await titles()).toEqual(["a", "b"])
    expect((await world.call("alice", "POST", undefined, { owner: "alice", title: "c" })).status).toBe(201)
    expect(await titles()).toEqual(["a", "b", "c"])
    expect((await world.call("alice", "PATCH", "1", { title: "z" }, { version: 1 })).status).toBe(200)
    expect(await titles()).toEqual(["z", "b", "c"])
    expect((await world.call("alice", "DELETE", "2", undefined, { version: 1 })).status).toBe(200)
    expect(await titles()).toEqual(["z", "c"])
    world.rows().get("1")!.title = "by hand"
    expect(await titles()).toEqual(["z", "c"])
    await invalidateEntityCache({ definition: orderEntity, getCacheAdapter: async () => world.cache, context: await world.context("alice") })
    expect(await titles()).toEqual(["by hand", "c"])
    const before = loads.count
    await get("eve")
    expect(loads.count).toBe(before)
  })

  it("is not cleared by a write to an entity it does not name", async () => {
    const other = defineEntity({ ...orderInput, entity: { ...orderInput.entity, name: "Note" }, cache: { tag: "note", keyPrefix: "note" } } as never)
    const get = reader({ returns: "plain", contract: orderContract({ output: s.object({ count: s.integer() }) }), cache: { reads: [other] } })
    await get("alice")
    await world.call("alice", "POST", undefined, { owner: "alice", title: "c" })
    await get("alice")
    expect(loads.count).toBe(1)
    await invalidateEntityCache({ definition: other, getCacheAdapter: async () => world.cache, context: await world.context("alice") })
    await get("alice")
    expect(loads.count).toBe(2)
  })

  it("does not serve what an older declaration stored", async () => {
    await reader()("alice")
    const narrowed = await reader({ contract: orderContract({ output: s.object({ items: s.array(s.object({ id: s.string() })) }) }) })("alice")
    expect(narrowed.body).toEqual({ items: [{ id: "1" }, { id: "2" }] })
    expect(loads.count).toBe(2)
  })

  it("stores for ttlMs, and does not store an answer above maxEntryBytes or an error", async () => {
    const set = vi.spyOn(world.cache, "set")
    await reader({ cache: { reads: [orderEntity], ttlMs: 1234 } })("alice")
    expect(set.mock.calls.map((call) => call[2])).toContain(1234)
    const small = reader({ cache: { reads: [orderEntity], maxEntryBytes: 5 } })
    loads.count = 0
    await small("bob"); await small("bob")
    expect(loads.count).toBe(2)
    const defaults = { cache: { ttlMs: 4321, maxEntryBytes: 5 } }
    await reader({ cache: { reads: [orderEntity], maxEntryBytes: 10_000 } }, (runtime) => ({ ...runtime, defaults }))("bob")
    expect(set.mock.calls.map((call) => call[2])).toContain(4321)
    const smallByDefault = reader({}, (runtime) => ({ ...runtime, defaults }))
    loads.count = 0
    await smallByDefault("dan"); await smallByDefault("dan")
    expect(loads.count).toBe(2)
    expect(() => reader({}, (runtime) => ({ ...runtime, defaults: { cache: { ttlMs: 0 } } }))).toThrow(/defaults\.cache\.ttlMs/)
    let calls = 0
    const failing = reader({ load: async () => { calls += 1; throw new Error("down") } })
    await failing("dan"); await failing("dan")
    expect(calls).toBe(2)
  })
})

describe("the rate limit of a custom read", () => {
  const limited = (rateLimit: Record<string, unknown> = {}) => ({ contract: orderContract({ rateLimited: true }), rateLimit: { max: 1, timeWindow: "1 minute", consistency: "atomic", ...rateLimit } })

  it("counts each caller, in the store of the runtime, and refuses before load", async () => {
    const store = new InMemoryRateLimitStore()
    const get = reader({ ...limited(), cache: undefined }, withDeps({ getRateLimitStore: async () => store }))
    expect([(await get("alice")).status, (await get("alice")).status, (await get("bob")).status]).toEqual([200, 429, 200])
    expect(loads.count).toBe(2)
  })

  it("uses the declared key, and counts a best-effort limit in the cache", async () => {
    const get = reader(limited({ consistency: "best-effort", key: () => "everyone" }))
    expect([(await get("alice")).status, (await get("bob")).status]).toEqual([200, 429])
  })

  it("does not share a counter with a write of the same module and action", async () => {
    const store = new InMemoryRateLimitStore()
    const keys: string[] = []
    const spy = new Proxy(store, { get: (target, name) => { const value = Reflect.get(target, name, target) as unknown; return typeof value === "function" ? (...args: unknown[]) => { keys.push(typeof args[0] === "string" ? args[0] : JSON.stringify(args[0])); return (value as (...a: unknown[]) => unknown).apply(target, args) } : value } })
    await reader(limited(), withDeps({ getRateLimitStore: async () => spy }))("alice")
    expect(keys.join()).toContain(":custom-read:sales:read:titled:alice:")
  })
})

describe("the consistency of a custom read", () => {
  const consistent = { contract: orderContract({ query: { title: s.string().optional(), consistency: s.string().optional() } }), consistency: { allow: ["strong"] } }
  const primary = { source: "main", capabilities: { readConsistency: ["strong"], topology: "primary", writable: true, localTransactions: true } }
  const routed = (served: string[], forge = false) => (runtime: CrudRuntime): CrudRuntime => ({ ...runtime, resolveReadPersistence: async ({ context, declaration }: { context: never; declaration: string }) => {
    served.push(declaration)
    const selection = await selectReadSource({ declaration: declaration as never, candidates: [primary as never] })
    return { persistence: runtime.createPersistence(context), selection: forge ? { ...selection } : selection }
  } }) as never

  it("routes a declared class, tells load, reports the source and never uses the cache", async () => {
    const served: string[] = []
    let told: unknown
    const get = reader({ ...consistent, load: async ({ consistency }: { consistency?: unknown }) => { loads.count += 1; told = consistency; return { items: [], count: 0 } } }, routed(served))
    const answer = await get("alice", "?consistency=strong")
    await get("alice", "?consistency=strong")
    expect(answer.status).toBe(200)
    expect(told).toBe("strong")
    expect(answer.headers.get("x-xonava-read-source")).toBe("primary")
    expect(served).toEqual(["strong", "strong"])
    expect(loads.count).toBe(2)
    await get("alice"); await get("alice")
    expect(loads.count).toBe(3)
    expect(served).toHaveLength(2)
  })

  it.each([[true, true], [undefined, false]])("passes fallbackToPrimary: %s on to the router", async (declared, wanted) => {
    let asked: unknown
    const contract = orderContract({ query: { consistency: s.string().optional(), maxLagMs: s.integer().optional() } })
    const get = reader({ contract, consistency: { allow: ["bounded-stale"], minLagMs: 10, ...(declared === undefined ? {} : { fallbackToPrimary: declared }) } }, (runtime) => ({ ...runtime, resolveReadPersistence: async ({ declaration }: { declaration: unknown }) => { asked = declaration; throw new Error("no replica") } }) as never)
    await get("alice", "?consistency=bounded-stale&maxLagMs=50")
    expect((asked as { fallbackToPrimary?: boolean }).fallbackToPrimary ?? false).toBe(wanted)
  })

  it("refuses a proof the router did not issue", async () => {
    expect((await reader(consistent, routed([], true))("alice", "?consistency=strong")).status).toBe(500)
    expect(loads.count).toBe(0)
  })

  it("refuses a class it does not allow", async () => {
    expect((await reader(consistent, routed([]))("alice", "?consistency=eventual")).status).toBe(400)
  })
})

describe("the audit of a custom read", () => {
  it("records who read, how many records and a fingerprint of the input, for cached answers too", async () => {
    const records: Record<string, any>[] = []
    const get = reader({ audit: { resource: "orders" } }, (runtime) => ({ ...runtime, auditSinkFactory: () => ({ write: async (record: never) => { records.push(record) } }) }) as never)
    await get("alice", "?title=a"); await get("alice", "?title=a"); await get("alice", "?title=b"); await get("carol")
    expect(records).toHaveLength(3)
    expect(records[0]).toMatchObject({ action: "orders.titled", resourceType: "orders", tenantId: "t1", metadata: { resultCount: 1 } })
    expect(records[0]!.metadata.queryFingerprint).toBe(records[1]!.metadata.queryFingerprint)
    expect(records[0]!.metadata.queryFingerprint).not.toBe(records[2]!.metadata.queryFingerprint)
    expect(JSON.stringify(records)).not.toContain('"title"')
  })
})

