import { beforeEach, describe, expect, it, vi } from "vitest"
import { Predicate } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { createInMemoryLiveBus, type LiveBus } from "@xonava/core/live"
import { createFrameworkReadHandler } from "../createFrameworkReadHandler"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import { allowUnrestricted } from "./allowUnrestricted"
import { orderRead, reported, request, withRoute } from "./customReadFixture"
import { liveWorld, orderEntity, orderInput, type Order } from "./liveQueryFixture"

const noteEntity = defineEntity({ ...orderInput, entity: { ...orderInput.entity, name: "Note" }, cache: { tag: "note", keyPrefix: "note" } } as never)
const uncached = defineEntity({ ...orderInput, entity: { ...orderInput.entity, name: "Draft" }, cache: false } as never)
const platformEntity = defineEntity({ ...orderInput, entity: { name: "Plan", primaryKey: "id", versionField: "version", fields: orderInput.entity.fields }, entityScope: { kind: "platform", acknowledged: true } } as never)

let world: ReturnType<typeof liveWorld>
/** What reached the cache and the bus, in the order it did. */
let log: string[]
let failCache: boolean
let busDown: boolean
beforeEach(() => {
  const inner = createInMemoryLiveBus()
  busDown = false
  const bus: LiveBus = { ...inner, publish: async (...message) => { if (busDown) throw new Error("the bus is down"); log.push(`signal ${JSON.stringify(message)}`); return inner.publish(...message) } }
  log = []
  failCache = false
  reported.length = 0
  world = liveWorld({ bus })
  const advance = world.cache.advanceTagGeneration!.bind(world.cache)
  vi.spyOn(world.cache, "advanceTagGeneration").mockImplementation(async (tag) => { if (failCache) throw new Error("the cache is down"); log.push(`clear ${tag}`); return advance(tag) })
  world.seed({ id: "1", title: "old" }, { id: "2", title: "old", tenantId: "t2", owner: "eve" })
})

type Over = Record<string, unknown>
const args = (over: Over = {}, tenant = "t1") => {
  const runtime = withRoute(world.apps[tenant]!.runtime, "retitle", { method: "POST", pathTemplate: "/orders/:id/retitle", operationKey: "sales.retitle", mutation: { allowed: true } } as never)
  return {
    adapterDeps: runtime.adapterDeps, requestNormalization: runtime.requestNormalization, routeKey: "retitle", scope: { scope: "tenant" }, moduleKey: "sales", action: "update", skipCapabilityCheck: true,
    runtimeCapabilities: { deferredExecution: false, cache: true }, createPersistence: runtime.createPersistence, getCacheAdapter: runtime.getCacheAdapter,
    changes: [orderEntity], live: { bus: world.bus },
    definition: {
      key: "sales.retitle", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" }, authorization: allowUnrestricted,
      execute: async ({ operation }: { operation: { persistence: { repository: (entity: unknown) => { updateOneWhereReturning: (filter: unknown, patch: unknown, options: unknown) => Promise<Order> } } } }) =>
        operation.persistence.repository(orderEntity.entity).updateOneWhereReturning(Predicate.eq("id", "1"), { title: "new" }, { optimisticConcurrency: { expectedVersion: world.rows().get("1")!.version } }),
    },
    resolveInput: async () => ({}),
    resolveResourceIdentity: () => ({ entity: "Order", id: "1" }),
    recoverCommittedResponse: async () => world.rows().get("1"),
    ...over,
  } as never
}
const writer = (over: Over = {}) => {
  const handler = createFrameworkWriteHandler(args(over))
  return async (key = "k-1") => (await handler(request("/orders/1/retitle", { cookie: "user=alice", "idempotency-key": key }, { method: "POST" }))).status
}
const clears = () => log.filter((entry) => entry.startsWith("clear"))
const signals = () => log.filter((entry) => entry.startsWith("signal"))

describe("changes on a write handler", () => {
  it("clears the cached answers, then signals, so a refetch gets the new answer", async () => {
    const read = createFrameworkReadHandler(withRoute(world.apps.t1!.runtime, "titled"), orderRead())
    const titles = async () => (await (await read(request("/custom/titled", { cookie: "user=alice" }))).json() as { items: Order[] }).items.map(({ title }) => title)
    expect(await titles()).toEqual(["old"])
    expect((await world.call("alice", "GET")).body.rows![0]!.title).toBe("old")
    log.length = 0
    expect(await writer()()).toBe(200)
    expect(await titles()).toEqual(["new"])
    expect((await world.call("alice", "GET")).body.rows![0]!.title).toBe("new")
    const last = log.findLastIndex((entry) => entry.startsWith("clear"))
    expect(last).toBeGreaterThanOrEqual(0)
    expect(log.findIndex((entry) => entry.startsWith("signal"))).toBeGreaterThan(last)
    expect(log.join()).not.toContain("t2")
  })

  it("does nothing when the write fails, and nothing more on a replay", async () => {
    world.failures.commit = true
    expect(await writer()()).toBe(409)
    expect(log).toEqual([])
    world.failures.commit = false
    const send = writer()
    expect(await send()).toBe(200)
    const done = [...log]
    expect(await send()).toBe(200)
    expect(log).toEqual(done)
  })

  it("clears nothing it cannot reach: with the cache down the write stays owed, and the retry clears and signals", async () => {
    failCache = true
    const send = writer()
    expect(await send()).toBe(500)
    expect(world.rows().get("1")!.title).toBe("new")
    // No signal before the cache is clear: a client would refetch the old answer.
    expect(log).toEqual([])
    failCache = false
    expect(await send()).toBe(200)
    expect(clears().length).toBeGreaterThan(0)
    expect(signals().length).toBeGreaterThan(0)
    expect(world.rows().get("1")!.version).toBe(2)
  })

  it("does both again when the process stopped before the receipt was completed", async () => {
    world.idempotency.failComplete = true
    const send = writer()
    expect(await send()).toBe(500)
    log.length = 0
    world.idempotency.failComplete = false
    expect(await send()).toBe(200)
    expect(log.findIndex((entry) => entry.startsWith("signal"))).toBeGreaterThan(log.findLastIndex((entry) => entry.startsWith("clear")))
    expect(clears().length).toBeGreaterThan(0)
  })

  it("still clears and signals on a retry whose response cannot be rebuilt", async () => {
    world.idempotency.failComplete = true
    const send = writer({ recoverCommittedResponse: async () => null })
    await send()
    log.length = 0
    world.idempotency.failComplete = false
    expect(await send()).toBe(409)
    expect(clears().length).toBeGreaterThan(0)
    expect(signals().length).toBeGreaterThan(0)
  })

  it("still clears and signals when the receipt names no resource to rebuild the response from", async () => {
    const port = { acquire: async () => ({ outcome: "business-committed", token: "t", invalidations: ["owed"] }), renew: async () => undefined, complete: async () => undefined, abandon: async () => undefined, markCommittedInTransaction: async () => undefined }
    const { adapterDeps } = args() as { adapterDeps: object }
    expect(await writer({ adapterDeps: { ...adapterDeps, createIdempotencyPort: () => port } })()).toBe(409)
    expect(clears().join()).toContain("owed")
    expect(signals().length).toBeGreaterThan(0)
  })

  it("takes a function of the validated request, with the ids to signal, once for each request", async () => {
    const changes = vi.fn(async () => [{ entity: orderEntity, ids: ["1"] }, { entity: noteEntity }, { entity: uncached }])
    expect(await writer({ changes })()).toBe(200)
    expect(changes).toHaveBeenCalledTimes(1)
    expect(changes).toHaveBeenCalledWith({ validated: expect.anything(), context: expect.objectContaining({ scopeId: expect.any(String) }) })
    expect(clears().join()).toContain("note")
    expect(signals().join()).toContain("sales%3AOrder")
    expect(signals().join()).toContain("sales%3ANote")
    expect(signals().join()).toContain("sales%3ADraft")
    expect(signals().join()).toContain("sales%3AOrder&id=1")
  })

  it("clears without a bus, and signals an entity whose cache is off without a cache", async () => {
    expect(await writer({ live: undefined })()).toBe(200)
    expect(clears().length).toBeGreaterThan(0)
    expect(signals()).toEqual([])
    log.length = 0
    expect(await writer({ changes: [uncached], getCacheAdapter: undefined })("k-2")).toBe(200)
    expect(clears()).toEqual([])
    expect(signals().length).toBeGreaterThan(0)
  })

  it("answers the write when the bus is down", async () => {
    busDown = true
    expect(await writer()()).toBe(200)
    expect(clears().length).toBeGreaterThan(0)
  })

  it.each([
    ["a copied entity", () => [{ entity: { ...orderEntity } }], {}, /made by defineEntity/],
    ["an entity of another scope", () => [{ entity: platformEntity }], {}, /platform-scoped/],
    ["a cached entity without a cache adapter", () => [{ entity: orderEntity }], { getCacheAdapter: undefined }, /no cache adapter provider/],
  ])("refuses, before the write, %s from the function", async (_name, changes, over, message) => {
    expect(await writer({ changes, ...over })()).toBe(500)
    expect(reported.at(-1)!.message).toMatch(message)
    expect(world.rows().get("1")!.title).toBe("old")
  })

  it.each<[string, Over, RegExp]>([
    ["changes with invalidateTags", { invalidateTags: async () => ["x"] }, /both changes and invalidateTags/],
    ["changes with live", { live: { bus: {}, changed: () => null } }, /both changes and live.changed/],
    ["an empty list", { changes: [] }, /name no entity/],
    ["something that is not a list", { changes: { entity: orderEntity } }, /name no entity/],
    ["a copied entity", { changes: [{ ...orderEntity }] }, /made by defineEntity/],
    ["an entity from JSON", { changes: [JSON.parse(JSON.stringify(orderEntity))] }, /made by defineEntity/],
    ["an entity named twice", { changes: [orderEntity, orderEntity] }, /lists an entity twice/],
    ["an entity of another scope", { changes: [platformEntity] }, /"Plan", which is platform-scoped/],
    ["a cached entity without a cache adapter", { getCacheAdapter: undefined }, /without a cache adapter provider/],
    ["an operation that keeps no receipt", { definition: { key: "sales.retitle", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization: allowUnrestricted, execute: async () => ({}) }, resolveResourceIdentity: undefined, recoverCommittedResponse: undefined }, /idempotency mode "forbidden"/],
  ])("refuses %s when the handler is built", (_name, over, message) => {
    expect(() => createFrameworkWriteHandler(args(over))).toThrow(message)
  })
})
