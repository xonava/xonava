import { afterEach, describe, expect, it, vi } from "vitest"
import { createSchemaGuard } from "@xonava/core/bootstrap"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { createInMemoryLiveBus, type LiveBus, type LiveMessage } from "@xonava/core/live"
import { entityLiveAccess, invalidateEntityCache } from "../entityLive"
import { LIST, liveWorld, orderEntity, orderInput, RECORD, type Order } from "./liveQueryFixture"
import { makeWrite, scriptedPort } from "./writeHandlerHarness"

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const io = { signal: new AbortController().signal }
const T1 = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })
const listTopic = "entity.list?entity=sales%3AOrder"
const recordTopic = (id: string) => `entity.record?entity=sales%3AOrder&id=${id}`

/** A bus that keeps what was published, and can run something at that moment. */
function recordingBus(during?: () => unknown) {
  const published: [string, readonly LiveMessage[]][] = []; const inner = createInMemoryLiveBus()
  const bus: LiveBus = { publish: async (scopeId, messages) => { published.push([scopeId, messages]); await during?.(); await inner.publish(scopeId, messages) }, subscribe: (listener) => inner.subscribe(listener) }
  return { bus, published, topics: () => published.map(([, messages]) => messages.map(({ topic }) => topic)) }
}

describe("live queries over real sockets", () => {
  it("one client writes, the other is told and reads the new value through the cached route", async () => {
    const world = liveWorld(); world.seed({ id: "o1" })
    const live = await world.listen(); cleanups.push(live.close)
    const seen: string[] = []; let listed: string[] = []
    const reader = live.connect("bob")
    const record = reader.watch(RECORD("o1"), async () => { seen.push((await world.call("bob", "GET", "o1")).body.title as string) })
    const list = reader.watch(LIST, async () => { listed = (await world.call("bob", "GET")).body.rows!.map(({ title }) => title) })
    await expect.poll(() => [seen, listed]).toEqual([["old"], ["old"]])
    // Both answers are in the cache now.
    expect((await world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1 })).status).toBe(200)
    await expect.poll(() => [seen, listed]).toEqual([["old", "new"], ["new"]])
    expect(record.changes).toEqual([{ reason: "subscribed" }, { reason: "changed", kind: "changed" }]); expect(list.changes).toEqual(record.changes)
    expect((await world.call("alice", "POST", undefined, { owner: "alice", title: "second" })).status).toBe(201)
    await expect.poll(() => listed).toEqual(["new", "second"]); expect(record.changes).toHaveLength(2)
    expect((await world.call("alice", "DELETE", "o1", undefined, { version: 2 })).status).toBe(200)
    await expect.poll(() => listed).toEqual(["second"]); expect(record.changes).toHaveLength(3)
  })

  it("refuses a caller who may not read, and tells another tenant nothing", async () => {
    const world = liveWorld(); world.seed({ id: "o1" }, { id: "o2", tenantId: "t2" })
    const live = await world.listen(); cleanups.push(live.close)
    const carol = live.connect("carol"); const [list, record] = [carol.watch(LIST), carol.watch(RECORD("o1"))]
    const dan = live.connect("dan"); const [danList, danRecord] = [dan.watch(LIST), dan.watch(RECORD("o1"))]
    const eve = live.connect("eve"); const [eveList, eveRecord, eveOther] = [eve.watch(LIST), eve.watch(RECORD("o2")), eve.watch(RECORD("o1"))]
    await expect.poll(() => [list, record, danRecord, eveOther].map(({ ends }) => ends)).toEqual([["denied"], ["denied"], ["denied"], ["denied"]])
    await expect.poll(() => [danList, eveList, eveRecord].map(({ changes }) => changes.length)).toEqual([1, 1, 1])
    await world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1 })
    // The list tells that something changed, also to one who may not read what: no id is given.
    await expect.poll(() => danList.changes).toEqual([{ reason: "subscribed" }, { reason: "changed", kind: "changed" }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect([eveList, eveRecord].map(({ changes }) => changes.length)).toEqual([1, 1])
    expect([list, record, danRecord, eveOther].map(({ changes }) => changes)).toEqual([[], [], [], []])
  })

  it("ends the subscriptions of a permission that was lost, at the next check", async () => {
    const world = liveWorld({ timings: { recheckMs: 1_000 } }); world.seed({ id: "o1" })
    const live = await world.listen(); cleanups.push(live.close)
    const bob = live.connect("bob"); const [list, record] = [bob.watch(LIST), bob.watch(RECORD("o1"))]
    await expect.poll(() => [list, record].map(({ changes }) => changes.length)).toEqual([1, 1])
    world.rights.set("bob", "own")
    await expect.poll(() => record.ends, { timeout: 4_000 }).toEqual(["ended"]); expect(list.ends).toEqual([])
    world.rights.set("bob", "none")
    await expect.poll(() => list.ends, { timeout: 4_000 }).toEqual(["ended"])
    await world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1 }); await new Promise((resolve) => setTimeout(resolve, 50))
    expect([list, record].map(({ changes }) => changes.length)).toEqual([1, 1])
  }, 15_000)

  it("a record check that fails closes the connection, and the client starts over when it works again", async () => {
    const world = liveWorld({ timings: { recheckMs: 1_000 } }); world.seed({ id: "o1" })
    const live = await world.listen(); cleanups.push(live.close)
    const bob = live.connect("bob"); const record = bob.watch(RECORD("o1"))
    await expect.poll(() => record.changes).toHaveLength(1)
    world.failures.read = true
    await expect.poll(() => bob.client.state, { timeout: 4_000 }).not.toBe("open")
    world.failures.read = false
    await expect.poll(() => record.changes.at(-1), { timeout: 4_000 }).toEqual({ reason: "gap" }); expect(record.ends).toEqual([])
  }, 15_000)
})

describe("what a write signals", () => {
  it("nothing without the setting", async () => {
    const { bus, published } = recordingBus(); const world = liveWorld({ bus, runtime: { live: undefined as never } }); world.seed({ id: "o1" })
    await world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1 }); expect(published).toEqual([])
  })

  it("the list and the record, once, in the scope of the write and without data", async () => {
    const { bus, published } = recordingBus(); const world = liveWorld({ bus }); world.seed({ id: "o1" }, { id: "o2", tenantId: "t2" })
    const { body } = await world.call("alice", "POST", undefined, { owner: "alice", title: "x" })
    await world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1 }); await world.call("alice", "DELETE", "o1", undefined, { version: 2 })
    await world.call("eve", "PATCH", "o2", { title: "new" }, { version: 1 })
    const messages = (id: string) => [{ topic: listTopic, kind: "changed" }, { topic: recordTopic(id), kind: "changed" }]
    expect(published).toEqual([[T1, messages(body.id as string)], [T1, messages("o1")], [T1, messages("o1")], [encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }), messages("o2")]])
  })

  it("nothing when the write is refused, fails or is rolled back", async () => {
    const { bus, published } = recordingBus(); const world = liveWorld({ bus }); world.seed({ id: "o1" })
    expect((await world.call("carol", "PATCH", "o1", { title: "x" }, { version: 1 })).status).toBe(403)
    expect((await world.call("alice", "PATCH", "o1", { title: "x" }, { version: 7 })).status).toBe(409)
    world.failures.commit = true
    expect((await world.call("alice", "PATCH", "o1", { title: "x" }, { version: 1 })).status).toBe(409)
    expect((await world.call("alice", "POST", undefined, { owner: "alice", title: "x" })).status).toBe(409)
    expect(world.rows().get("o1")!.title).toBe("old"); expect(published).toEqual([])
  })

  it("again, once, when a retry finds the write committed but not completed; not when it is only answered again", async () => {
    const { bus, topics } = recordingBus(); const world = liveWorld({ bus }); world.seed({ id: "o1" })
    world.idempotency.failComplete = true
    const write = () => world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1, key: "k" })
    expect((await write()).status).toBe(500); expect(topics()).toHaveLength(1)
    world.idempotency.failComplete = false
    expect(await write()).toMatchObject({ status: 200, body: { title: "new" } }); expect(topics()).toEqual([[listTopic, recordTopic("o1")], [listTopic, recordTopic("o1")]])
    expect((await write()).status).toBe(200); expect(topics()).toHaveLength(2)
  })

  it("again for a record that is gone by the time of the retry", async () => {
    const { bus, topics } = recordingBus(); const world = liveWorld({ bus }); world.seed({ id: "o1" })
    world.idempotency.failComplete = true
    const write = () => world.call("alice", "PATCH", "o1", { title: "new" }, { version: 1, key: "k" })
    await write(); world.idempotency.failComplete = false; world.rows().delete("o1")
    expect((await write()).status).toBe(409); expect(topics()).toHaveLength(2)
  })

  it("names the stored id, however the request wrote it, and retires that record's cached answer", async () => {
    const { bus, topics } = recordingBus(); const world = liveWorld({ bus }); world.seed({ id: "ab" })
    expect((await world.call("bob", "GET", "ab")).body.title).toBe("old")
    expect((await world.call("alice", "PATCH", "AB", { title: "new" }, { version: 1 })).status).toBe(200)
    expect(topics()).toEqual([[listTopic, recordTopic("ab")]]); expect((await world.call("bob", "GET", "ab")).body.title).toBe("new")
    await world.call("alice", "DELETE", "AB", undefined, { version: 2 }); expect(topics().at(-1)).toEqual([listTopic, recordTopic("ab")])
  })
})

describe("the order of invalidation and signal", () => {
  it("a client that reads at the moment of the signal never gets the old cached answer", async () => {
    const answers: unknown[] = []
    const { bus } = recordingBus(async () => { answers.push((await world.call("bob", "GET", "o1")).body.title, (await world.call("bob", "GET")).body.rows!.map(({ title }: Order) => title)) })
    const world = liveWorld({ bus }); world.seed({ id: "o1", title: "v1" })
    for (let version = 1; version <= 20; version++) {
      await world.call("bob", "GET", "o1"); await world.call("bob", "GET")
      await world.call("alice", "PATCH", "o1", { title: `v${version + 1}` }, { version })
    }
    expect(answers).toEqual(Array.from({ length: 20 }, (_, index) => [`v${index + 2}`, [`v${index + 2}`]]).flat())
  })

  it("the signal waits for a slow invalidation, and is not sent when it fails; the retry does both", async () => {
    const steps: string[] = []; const { bus, topics } = recordingBus(() => { steps.push("signal") }); const world = liveWorld({ bus }); world.seed({ id: "o1" })
    const advance = world.cache.advanceTagGeneration.bind(world.cache)
    const slow = vi.spyOn(world.cache, "advanceTagGeneration").mockImplementation(async (...args) => { await new Promise((resolve) => setTimeout(resolve, 5)); steps.push("invalidate"); return advance(...args) })
    await world.call("alice", "PATCH", "o1", { title: "a" }, { version: 1 })
    expect(steps).toContain("invalidate"); expect(steps.indexOf("signal")).toBe(steps.length - 1); expect(steps.filter((step) => step === "signal")).toHaveLength(1)
    slow.mockImplementation(async () => { throw new Error("cache down") })
    const write = () => world.call("alice", "PATCH", "o1", { title: "b" }, { version: 2, key: "k" })
    expect((await write()).status).toBe(500); expect(world.rows().get("o1")!.title).toBe("b"); expect(topics()).toHaveLength(1)
    slow.mockRestore(); expect((await write()).status).toBe(200); expect(topics()).toHaveLength(2)
  })

  it("the receipt is completed while the bus still hangs, and the write succeeds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const port = scriptedPort(); const events: unknown[] = []
      const { send } = makeWrite({ resolveResourceIdentity: () => ({ entity: "m", id: "1" }), recoverCommittedResponse: async () => null, live: { bus: { publish: () => new Promise(() => undefined) }, changed: () => ({ entity: orderEntity }) } }, { port, deps: { telemetry: { emit: (event: { name: string }) => { events.push(event.name) } } } })
      const answer = send()
      // Hashing the receipt runs on other threads, so no number of turns is enough on a busy machine; the time limit of the test ends the wait.
      while (port.complete.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
      expect(port.complete).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000); expect((await answer).status).toBe(200); expect(events).toContain("live.publish.failed")
    } finally { vi.useRealTimers() }
  })
})

describe("the `live` setting of a write handler", () => {
  const world = (changed: unknown, over: Record<string, unknown> = {}, options: Parameters<typeof makeWrite>[1] = {}) => {
    const { bus, topics } = recordingBus(); const events: { name: string }[] = []
    return { ...makeWrite({ live: { bus, changed }, ...over }, { deps: { telemetry: { emit: (event: { name: string }) => { events.push(event) } } }, ...options }), topics, events }
  }

  it("gets the result, the receipt's resource and the caller, and may invalidate first", async () => {
    const steps: string[] = []; const changed = vi.fn(() => ({ entity: orderEntity, ids: ["1"], invalidate: async () => { steps.push("invalidated") } }))
    const plain = world(changed); expect((await plain.send()).status).toBe(200)
    expect(changed).toHaveBeenLastCalledWith({ result: { id: "created" }, context: expect.objectContaining({ scopeId: expect.any(String) as string }) as unknown })
    expect(plain.topics()).toEqual([[listTopic, recordTopic("1")]]); expect(steps).toEqual(["invalidated"])
    const resource = { entity: "m", id: "7" }
    const keyed = world(changed, { resolveResourceIdentity: () => resource, recoverCommittedResponse: async () => null }); await keyed.send()
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ result: { id: "created" }, resource })); expect(keyed.topics()).toHaveLength(1)
  })

  it("nothing for a business action whose transaction is rolled back", async () => {
    const rolledBack = world(() => ({ entity: orderEntity }), {}, { definition: { after: async () => { throw new Error("in the transaction") } } })
    expect((await rolledBack.send()).status).toBe(500); expect(rolledBack.topics()).toEqual([])
  })

  it("signals nothing for no change, and a callback that throws does not fail the write", async () => {
    const none = world(() => undefined); expect((await none.send()).status).toBe(200); expect(none.topics()).toEqual([])
    const broken = world(() => { throw new TypeError("x") }); expect((await broken.send()).status).toBe(200); expect(broken.topics()).toEqual([])
    expect(broken.events.find(({ name }) => name === "live.publish.failed")).toMatchObject({ severity: "warn", attributes: { errorType: "TypeError" } })
  })
})

describe("who may subscribe to an entity", () => {
  it("agrees with the detail route for every caller and id", async () => {
    const world = liveWorld(); world.seed({ id: "a1" }, { id: "d1", owner: "dan" }, { id: "e1", tenantId: "t2", owner: "eve" }, { id: "n1", owner: "nobody" })
    const answers = new Set<boolean>()
    for (const user of ["alice", "bob", "dan", "carol", "eve"]) for (const id of ["a1", "d1", "e1", "n1", "missing", "x".repeat(201)]) {
      const allowed = await Promise.resolve(world.access.record(await world.context(user), id, io)).catch(() => false)
      expect(allowed, `${user} ${id}`).toBe((await world.call(user, "GET", id)).status === 200); answers.add(allowed)
    }
    expect(answers.size).toBe(2)
    // Readable by the route, but no signal would ever name it like this.
    expect((await world.call("alice", "GET", "A1")).status).toBe(200); expect(await world.access.record(await world.context("alice"), "A1", io)).toBe(false)
  })

  it("lets in to the list whoever may read some of it", async () => {
    const world = liveWorld(); const ask = async (user: string) => world.access.list(await world.context(user), io)
    expect(await ask("alice")).toBe(true); expect(await ask("dan")).toBe(true); await expect(ask("carol")).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("admits nobody without policies, to a disabled route, or through a schema that is behind", async () => {
    const world = liveWorld(); world.seed({ id: "a1" }); const context = await world.context("alice"); const { runtime } = world.apps.t1!
    const none = entityLiveAccess(orderEntity, { ...runtime, adapterDeps: { ...runtime.adapterDeps, resolveAbacBundle: async () => null } })
    await expect(none.list(context, io)).rejects.toMatchObject({ code: "FORBIDDEN" }); await expect(none.record(context, "a1", io)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const closed = entityLiveAccess(defineEntity({ ...orderInput, routes: { list: false, detail: false } }), runtime)
    expect(await closed.list(context, io)).toBe(false); expect(await closed.record(context, "a1", io)).toBe(false)
    const guard = createSchemaGuard({ check: async () => { throw new ConfigurationError("behind") } } as never)
    const behind = entityLiveAccess(orderEntity, { ...runtime, schemaGuard: guard }); await expect(behind.list(context, io)).rejects.toThrow(); await expect(behind.record(context, "a1", io)).rejects.toThrow()
  })

  it("uses the default id check of the detail route", async () => {
    const world = liveWorld(); const uuid = "0198c0de-0000-7000-8000-000000000001"; world.seed({ id: "a1" }, { id: uuid })
    const access = entityLiveAccess(defineEntity({ ...orderInput, validation: { createBody: orderInput.validation!.createBody!, updateBody: orderInput.validation!.updateBody! } }), world.apps.t1!.runtime)
    const context = await world.context("alice"); expect(await access.record(context, "a1", io)).toBe(false); expect(await access.record(context, uuid, io)).toBe(true)
  })

  it("compares the entity's own primary key", async () => {
    const world = liveWorld(); world.seed({ id: "a1", owner: "alice" })
    const keyed = entityLiveAccess(defineEntity({ ...orderInput, entity: { ...orderInput.entity, primaryKey: "owner" } } as typeof orderInput), world.apps.t1!.runtime)
    const context = await world.context("alice"); expect(await keyed.record(context, "alice", io)).toBe(true); expect(await keyed.record(context, "a1", io)).toBe(false)
  })

  it("asks for the entity's capability, in the entity's kind of scope, and stops when the check is given up", async () => {
    const world = liveWorld(); world.seed({ id: "a1" }); const context = await world.context("alice"); const { runtime } = world.apps.t1!
    const entity = (over: object) => entityLiveAccess(defineEntity({ ...orderInput, ...over } as typeof orderInput), runtime)
    await expect(entity({ policy: { customCapabilityKey: "view" } }).list(context, io)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(world.access.list({ ...context, scope: { kind: "platform", platformKey: "p" } } as never, io)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const read = vi.spyOn(runtime, "createPersistence"); await expect(world.access.record(context, "a1", { signal: AbortSignal.abort(new Error("given up")) })).rejects.toThrow("given up"); expect(read).not.toHaveBeenCalled()
  })

  it("accepts only a definition of defineEntity", async () => {
    const { runtime } = liveWorld().apps.t1!; const copy = { ...orderEntity } as typeof orderEntity
    for (const forged of [copy, JSON.parse(JSON.stringify(orderEntity)) as typeof orderEntity]) {
      expect(() => entityLiveAccess(forged, runtime)).toThrow("entityLiveAccess() requires an entity definition")
      await expect(invalidateEntityCache({ definition: forged, context: {} as never, getCacheAdapter: runtime.getCacheAdapter })).rejects.toThrow("invalidateEntityCache() requires an entity definition")
    }
  })
})

describe("retiring an entity's cache by hand", () => {
  it("retires the list and every record in the caller's scope only", async () => {
    const world = liveWorld(); world.seed({ id: "o1" }, { id: "o2", tenantId: "t2" })
    const read = async () => [(await world.call("alice", "GET", "o1")).body.title, (await world.call("alice", "GET")).body.rows![0]!.title, (await world.call("eve", "GET", "o2")).body.title]
    await read(); for (const row of world.rows().values()) row.title = "raw"
    expect(await read()).toEqual(["old", "old", "old"])
    await invalidateEntityCache({ definition: orderEntity, context: await world.context("alice"), getCacheAdapter: async () => world.cache })
    expect(await read()).toEqual(["raw", "raw", "old"])
  })

  it("does nothing for an entity without a cache", async () => {
    const uncached = defineEntity({ ...orderInput, cache: false })
    const getCacheAdapter = vi.fn(); await invalidateEntityCache({ definition: uncached, context: {} as never, getCacheAdapter }); expect(getCacheAdapter).not.toHaveBeenCalled()
  })
})
