import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../domain"
import { createOperationContext, isIssuedOperationEffect, runOperation, type MutationOperationContext } from "../../operation"
import type { PersistenceProvider } from "../../persistence"
import type { PostCommitContext } from "../../operation"
import type { TelemetryEvent } from "../../telemetry"
import { createInMemoryLiveBus, createLiveHub, defineEntityLiveTopics, liveChangeEffect, liveEntityKey, liveEntityMessages, MAX_LIVE_CHANGED_RECORDS, publishLiveChange, type LiveEntityAccess, type LiveMessage } from ".."
import { contextOf, FakeSocket, ManualClock, scopeOf, settle } from "./support"

const orders = { moduleKey: "sales", entity: { name: "Order" } }
const access = (over: Partial<LiveEntityAccess> = {}): LiveEntityAccess => ({ entity: orders, list: () => true, record: () => true, ...over })
const LIST = { topic: "entity.list?entity=sales%3AOrder", kind: "changed" }
const record = (id: string) => ({ topic: `entity.record?entity=sales%3AOrder&id=${encodeURIComponent(id)}`, kind: "changed" })

async function client(entities: readonly LiveEntityAccess[]) {
  const clock = new ManualClock(); const bus = createInMemoryLiveBus()
  const hub = createLiveHub({ bus, topics: defineEntityLiveTopics(entities), clock, random: () => 0 })
  const socket = new FakeSocket()
  const handle = (await hub.admit(async () => contextOf())).open(socket)
  const subscribe = (sub: string, topic: string, params: object) => handle.receive(JSON.stringify({ type: "subscribe", sub, topic, params }))
  return { clock, bus, hub, socket, subscribe }
}

describe("entity topics", () => {
  it("names an entity as its other defaults do", () => {
    expect(liveEntityKey(orders)).toBe("sales:Order")
    expect(liveEntityKey({ moduleKey: "sales", entity: { name: "Order", namespace: "eu" } })).toBe("sales:eu:Order")
  })

  it("signals the list without an id, and each record once", () => {
    expect(liveEntityMessages({ entity: orders })).toEqual([LIST])
    expect(liveEntityMessages({ entity: orders, ids: ["1", "2", "1", "a&b=ü"] })).toEqual([LIST, record("1"), record("2"), record("a&b=ü")])
  })

  it("leaves out an id no topic can hold and keeps the rest", () => {
    expect(liveEntityMessages({ entity: orders, ids: ["x".repeat(257), "", "\ud800", "ü".repeat(200), "1"] })).toEqual([LIST, record("1")])
  })

  it("signals only the list above the limit of records", () => {
    const ids = Array.from({ length: MAX_LIVE_CHANGED_RECORDS + 1 }, (_, index) => `r${index}`)
    expect(liveEntityMessages({ entity: orders, ids })).toEqual([LIST])
    expect(liveEntityMessages({ entity: orders, ids: ids.slice(1) })).toHaveLength(MAX_LIVE_CHANGED_RECORDS + 1)
    // Repeats do not count.
    expect(liveEntityMessages({ entity: orders, ids: [...ids.slice(1), ...ids.slice(1)] })).toHaveLength(MAX_LIVE_CHANGED_RECORDS + 1)
  })

  it("refuses an entity given twice, without its checks, or with a name no topic can hold", () => {
    expect(() => defineEntityLiveTopics([access(), access()])).toThrow(ConfigurationError)
    expect(() => defineEntityLiveTopics([access({ list: undefined as never })])).toThrow("need a list and a record check")
    expect(() => defineEntityLiveTopics([access({ record: true as never })])).toThrow("need a list and a record check")
    expect(() => defineEntityLiveTopics([access({ entity: { moduleKey: "m", entity: { name: "x".repeat(300) } } })])).toThrow("parameters are not valid")
  })

  it("asks the entity's own check, with the caller and the id, and tells its subscribers", async () => {
    const list = vi.fn<LiveEntityAccess["list"]>(() => true); const one = vi.fn<LiveEntityAccess["record"]>((_context, id) => id === "1")
    const other = access({ entity: { moduleKey: "sales", entity: { name: "Customer" } }, list: () => false })
    const { bus, socket, subscribe, clock } = await client([access({ list, record: one }), other])
    await subscribe("l", "entity.list", { entity: "sales:Order" })
    await subscribe("r1", "entity.record", { entity: "sales:Order", id: "1" })
    await subscribe("r2", "entity.record", { entity: "sales:Order", id: "2" })
    await subscribe("c", "entity.list", { entity: "sales:Customer" })
    await subscribe("u", "entity.list", { entity: "sales:Unknown" })
    await subscribe("v", "entity.record", { entity: "sales:Unknown", id: "1" })
    expect(socket.frames.slice(1)).toEqual([
      { type: "subscribed", sub: "l" }, { type: "subscribed", sub: "r1" }, { type: "refused", sub: "r2", reason: "denied" },
      { type: "refused", sub: "c", reason: "denied" }, { type: "refused", sub: "u", reason: "denied" }, { type: "refused", sub: "v", reason: "denied" },
    ])
    expect(list.mock.calls[0]![0].identity.actor.id).toBe("u1"); expect(list.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal)
    expect(one.mock.calls.map(([context, id, { signal }]) => [context.identity.actor.id, id, signal instanceof AbortSignal])).toEqual([["u1", "1", true], ["u1", "2", true]])
    socket.frames.length = 0
    await publishLiveChange(bus, scopeOf(), { entity: orders, ids: ["1"] }); await clock.advance(100)
    expect(socket.frames).toEqual([{ type: "signal", sub: "l", kind: "changed" }, { type: "signal", sub: "r1", kind: "changed" }])
    socket.frames.length = 0
    await publishLiveChange(bus, scopeOf("t2"), { entity: orders, ids: ["1"] }); await clock.advance(100)
    expect(socket.frames).toEqual([])
  })
})

describe("publishing a change", () => {
  const recorder = () => {
    const steps: unknown[] = []; const events: TelemetryEvent[] = []
    const bus = { publish: vi.fn(async (scopeId: string, messages: readonly LiveMessage[]) => { steps.push([scopeId, messages]) }) }
    return { steps, events, bus, telemetry: { emit: (event: TelemetryEvent) => { events.push(event) } } }
  }

  it("retires cached answers before it signals", async () => {
    const { steps, bus } = recorder()
    let release!: () => void
    const published = publishLiveChange(bus, "s", { entity: orders }, { invalidate: async () => { await new Promise<void>((resolve) => { release = resolve }); steps.push("invalidated") } })
    await settle(); expect(steps).toEqual([])
    release(); await published
    expect(steps).toEqual(["invalidated", ["s", [LIST]]])
  })

  it("signals nothing after a failed invalidation, reports it and does not throw", async () => {
    const { bus, events, telemetry } = recorder(); const clock = new ManualClock()
    await publishLiveChange(bus, "s", { entity: orders }, { invalidate: async () => { throw new Error("secret detail") }, telemetry, clock })
    await publishLiveChange(bus, "s", { entity: orders }, { invalidate: () => { throw new ConfigurationError("x") }, telemetry, clock })
    expect(bus.publish).not.toHaveBeenCalled()
    expect(events).toEqual(["UNKNOWN", "CONFIGURATION_ERROR"].map((errorCode) => ({ name: "live.publish.failed", severity: "warn", timestamp: clock.now(), attributes: { errorCode } })))
  })

  it("does not wait for an invalidation or a bus that hangs", async () => {
    vi.useFakeTimers()
    try {
      const { bus, events, telemetry } = recorder(); const never = () => new Promise<void>(() => undefined)
      const first = publishLiveChange(bus, "s", { entity: orders }, { invalidate: never, telemetry })
      await vi.advanceTimersByTimeAsync(5_000); await first
      expect(bus.publish).not.toHaveBeenCalled()
      const second = publishLiveChange({ publish: never }, "s", { entity: orders }, { telemetry })
      await vi.advanceTimersByTimeAsync(5_000); await second
      expect(events.map(({ attributes }) => attributes)).toEqual([{ errorCode: "TIMEOUT" }, { errorCode: "TIMEOUT" }])
    } finally { vi.useRealTimers() }
  })

  it("as an effect: issued by core, in the scope of the request or the given one", async () => {
    const { steps, bus } = recorder(); const invalidate = async () => { steps.push("invalidated") }
    const effect = liveChangeEffect({ bus, change: { entity: orders, ids: ["1"] }, invalidate })
    expect(isIssuedOperationEffect(effect)).toBe(true); expect(effect).toMatchObject({ effectKind: "commit-only", name: "live.entity-changed" })
    await effect.run({ request: contextOf() } as PostCommitContext)
    expect(steps).toEqual(["invalidated", [scopeOf(), [LIST, record("1")]]])
    steps.length = 0
    const scoped = liveChangeEffect({ bus, change: { entity: orders }, scopeId: "job" })
    await scoped.run({ request: contextOf() } as PostCommitContext); await scoped.run({} as PostCommitContext)
    expect(steps).toEqual([["job", [LIST]], ["job", [LIST]]])
    await expect(effect.run({} as PostCommitContext)).rejects.toThrow("Fix: pass scopeId")
  })

  it("in an operation: once after the commit, never after a rollback, and a failing bus does not fail the work", async () => {
    const { steps, bus } = recorder()
    const persistence = { dialect: "test", capabilities: { interactiveTransactions: true, atomicBatch: false }, repository: () => { throw new Error("unused") }, runInTransaction: async (work: (scoped: PersistenceProvider) => Promise<unknown>) => { const result = await work(persistence); steps.push("commit"); return result } } as unknown as PersistenceProvider
    const run = (execute: (operation: MutationOperationContext) => Promise<unknown>) => runOperation({
      operation: createOperationContext({ persistence, runtimeCapabilities: { deferredExecution: true, cache: false }, requireMutationPlan: false, request: contextOf() }), input: {},
      definition: { key: "live.open", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization: { authorize: async () => ({ allowed: true }) }, execute: ({ operation }) => execute(operation) },
    })
    const effect = () => liveChangeEffect({ bus, change: { entity: orders, ids: ["1", "2"] } })
    await expect(run(async (operation) => { await operation.addEffect(effect()); throw new Error("rolled back") })).rejects.toThrow("rolled back"); expect(steps).toEqual([])
    expect(await run(async (operation) => { await operation.addEffect(effect()); steps.push("written"); return "done" })).toBe("done")
    expect(steps).toEqual(["written", "commit", [scopeOf(), [LIST, record("1"), record("2")]]])
    bus.publish.mockRejectedValue(new Error("bus down")); expect(await run(async (operation) => { await operation.addEffect(effect()); return "done" })).toBe("done")
  })
})
