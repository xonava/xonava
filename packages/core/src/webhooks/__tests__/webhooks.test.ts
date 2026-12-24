import { describe, expect, it } from "vitest"
import { ConflictError } from "../../domain/errors"
import { EventRegistry } from "../../events/eventRegistry"
import { createWebhooks, type CreateWebhooksOptions } from "../webhooks"
import { harness, requestFor } from "./fixtures"

const project = () => ({})
const options = (over: Partial<Record<keyof CreateWebhooksOptions, unknown>> = {}) => ({
  store: {}, jobs: {}, encryption: {}, transport: {}, events: [{ type: "order.created", project }],
  environment: { services: { clock: { now: () => new Date(0) } } }, system: () => requestFor("t1"), authorize: () => ({ allowed: false }),
  ...over,
}) as unknown as CreateWebhooksOptions

describe("createWebhooks configuration", () => {
  it("refuses event declarations that are unnamed, reserved, repeated, unprojected or unregistered", () => {
    expect(() => createWebhooks(options())).not.toThrow()
    for (const events of [[{ type: 5, project }], [{ type: "", project }], [{ type: "  ", project }], [{ type: "webhooks.test", project }], [{ type: "a", project }, { type: "a", project }]]) {
      expect(() => createWebhooks(options({ events })), JSON.stringify(events)).toThrow(/declared once and not webhooks\.test/)
    }
    expect(() => createWebhooks(options({ events: [{ type: "a" }] }))).toThrow(/event a needs a project function/)
    const registry = new EventRegistry().register({ type: "order.created", currentVersion: 1, decode: (payload: unknown) => payload } as never)
    expect(() => createWebhooks(options({ registry }))).not.toThrow()
    expect(() => createWebhooks(options({ registry, events: [{ type: "a", project }] }))).toThrow(/a is not in the event registry/)
    expect(() => createWebhooks(options({ system: undefined }))).toThrow(/system identity/)
  })

  it("bounds the retention prune and cuts off by age", async () => {
    const calls: unknown[][] = []
    const webhooks = createWebhooks(options({ store: { pruneDeliveries: async (...args: unknown[]) => { calls.push(args); return 3 } }, now: () => new Date("2030-01-02T00:00:00.000Z") }))
    for (const bad of [{ olderThanMs: -1 }, { olderThanMs: Number.NaN }, { olderThanMs: Number.POSITIVE_INFINITY }, { olderThanMs: 0, limit: 0 }, { olderThanMs: 0, limit: 1.5 }, { olderThanMs: 0, limit: 10_001 }]) {
      expect(() => webhooks.retentionPrune(bad), JSON.stringify(bad)).toThrow(/olderThanMs of 0 or more and a limit of 1 to 10000/)
    }
    for (const limit of [1, 10_000]) expect(webhooks.retentionPrune({ olderThanMs: 0, limit }).limit).toBe(limit)
    const prune = webhooks.retentionPrune({ olderThanMs: 86_400_000 })
    expect([prune.name, prune.limit]).toEqual(["webhook-deliveries", 500])
    const io = {}
    expect(await prune.run(7, io as never)).toEqual({ deleted: 3 })
    expect(calls).toEqual([["2030-01-01T00:00:00.000Z", 7, io]])
  })

  it("takes the clock of the environment and random ids unless given others", async () => {
    const calls: string[] = []
    const webhooks = createWebhooks(options({ store: { pruneDeliveries: async (before: string) => { calls.push(before); return 0 } } }))
    await webhooks.retentionPrune({ olderThanMs: 0 }).run(1, {} as never)
    expect(calls).toEqual(["1970-01-01T00:00:00.000Z"])
    const h = harness()
    const { endpoint } = await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
    expect(endpoint.id).toMatch(/^whe_u\d{6}$/)
  })
})

describe("the URL policy", () => {
  it("is the one the application passed", async () => {
    const input = { url: "http://localhost:8080/h", eventTypes: ["order.created"] }
    await expect(harness().call("endpoints.create", input)).rejects.toThrow(/URL is refused/)
    expect((await harness({ urlPolicy: { allowLocalhost: true } }).call("endpoints.create", input)).endpoint.url).toBe(input.url)
  })
})

/** An endpoint with one queued delivery whose receiver answers 410, so the run stops the endpoint. */
async function gone(transactional: boolean) {
  const h = harness({ transactional, answers: [410] })
  const { endpoint } = await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
  await h.webhooks.publisher.publish(h.envelope("m1"))
  return { h, id: endpoint.id as string }
}
const stops = (h: ReturnType<typeof harness>) => h.recorded().filter((record) => record.action.startsWith("webhooks.endpoints.auto-"))

describe("stopping an endpoint", () => {
  it("records what it did, with the status and the reason", async () => {
    const { h, id } = await gone(true)
    await h.run(0)
    expect(stops(h)).toMatchObject([{ action: "webhooks.endpoints.auto-disable", resourceId: id, newValue: { changed: true, status: "disabled", reason: "the receiver answered 410 Gone" } }])
    expect(await h.store.getEndpoint("t1", id)).toMatchObject({ status: "disabled", statusReason: "the receiver answered 410 Gone", version: 2 })
  })

  it.each([1, 2])("reads again after %s refused writes", async (refusals) => {
    const { h, id } = await gone(true)
    const update = h.store.updateEndpoint
    let tries = 0
    h.store.updateEndpoint = async (record, from) => (++tries <= refusals ? false : update(record, from))
    await h.run(0)
    expect(tries).toBe(refusals + 1)
    expect(await h.store.getEndpoint("t1", id)).toMatchObject({ status: "disabled" })
  })

  it("gives up after three conflicts, and at once on any other error", async () => {
    for (const [failure, expected] of [[async () => false, 3], [async () => { throw new Error("store down") }, 1]] as const) {
      const { h } = await gone(true)
      let tries = 0
      h.store.updateEndpoint = () => { tries++; return failure() }
      await expect(h.run(0)).rejects.toThrow(expected === 3 ? ConflictError : "store down")
      expect(tries).toBe(expected)
    }
  })

  it.each([["disabled", true], ["disabled", false], ["paused", true]] as const)("leaves an endpoint that is already %s (transactional: %s)", async (status, transactional) => {
    const h = harness({ transactional, answers: status === "paused" ? [500] : [410], policy: { autoPauseAfter: 1 } })
    const { endpoint } = await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
    await h.webhooks.publisher.publish(h.envelope("m1"))
    const count = h.store.recordEndpointOutcome
    // Another writer stops the endpoint while the attempt is in flight.
    h.store.recordEndpointOutcome = async (...args) => {
      const current = (await h.store.getEndpoint("t1", endpoint.id))!
      await h.store.updateEndpoint({ ...current, status, statusReason: "by hand", version: current.version + 1 }, current.version)
      return count(...args)
    }
    await h.run(0)
    expect(await h.store.getEndpoint("t1", endpoint.id)).toMatchObject({ status, statusReason: "by hand", version: 2 })
    expect(stops(h)).toMatchObject([{ newValue: { changed: false } }])
  })

  it("does not pause a disabled endpoint, and ignores a deleted one", async () => {
    for (const [remove, expected] of [[false, "disabled"], [true, undefined]] as const) {
      const h = harness({ transactional: true, answers: [500], policy: { autoPauseAfter: 1 } })
      const { endpoint } = await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
      await h.webhooks.publisher.publish(h.envelope("m1"))
      const count = h.store.recordEndpointOutcome
      h.store.recordEndpointOutcome = async (...args) => {
        const failures = await count(...args)
        const current = (await h.store.getEndpoint("t1", endpoint.id))!
        if (remove) await h.store.deleteEndpoint("t1", endpoint.id)
        else await h.store.updateEndpoint({ ...current, status: "disabled", version: current.version + 1 }, current.version)
        return failures
      }
      await h.run(0)
      expect((await h.store.getEndpoint("t1", endpoint.id))?.status).toBe(expected)
      expect(stops(h)).toMatchObject([{ newValue: { changed: false } }])
    }
  })
})
