import { describe, expect, it } from "vitest"
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../domain"
import { standardWebhookVerifier } from "../signature"
import { WebhookTransportError } from "../types"
import { parseRetryAfter, resolveWebhookPolicy } from "../delivery"
import { harness } from "./fixtures"

const create = (h: ReturnType<typeof harness>, tenantId = "t1") => h.call("endpoints.create", { url: "https://example.com/hook", eventTypes: ["order.created"] }, tenantId)

const verify = (h: ReturnType<typeof harness>, index: number, secret: string) => {
  const request = h.sent[index]!
  return standardWebhookVerifier.verify({ headers: new Headers(request.headers), body: new TextEncoder().encode(request.body), secrets: [secret], now: h.now(), toleranceSeconds: 300 })
}

describe.each([["atomic batch", false], ["transaction", true]])("webhooks (%s)", (_name, transactional) => {
  it("delivers one signed, projected body per endpoint, once however often the message is published", async () => {
    const h = harness({ transactional })
    const { endpoint, secret } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    expect(h.sent).toHaveLength(1)
    expect(JSON.parse(h.sent[0]!.body)).toEqual({ type: "order.created", timestamp: "2030-01-01T00:00:00.000Z", data: { id: "o1" } })
    const { rows } = await h.call("deliveries.list", { endpointId: endpoint.id })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: "succeeded", attempts: 1, history: [{ attempt: 1, status: 200 }] })
    expect(verify(h, 0, secret)).toEqual({ messageId: rows[0].id })
  })

  it("never puts a secret in audit records, views or the stored endpoint", async () => {
    const h = harness({ transactional })
    const { endpoint, secret } = await create(h)
    const rotated = await h.call("endpoints.rotate-secret", { id: endpoint.id })
    const views = [await h.call("endpoints.get", { id: endpoint.id }), await h.call("endpoints.list", {}), rotated.endpoint]
    const stored = await h.store.getEndpoint("t1", endpoint.id)
    const everything = JSON.stringify([h.recorded(), views, stored])
    for (const value of [secret, rotated.secret]) expect(everything).not.toContain(value.slice("whsec_".length))
    expect(rotated.secret).not.toBe(secret)
    expect(h.recorded().map((record) => record.action)).toEqual(expect.arrayContaining(["webhooks.endpoints.create", "webhooks.endpoints.rotate-secret"]))
    expect(views[0]).not.toHaveProperty("secrets")
  })

  it("never reaches another tenant", async () => {
    const h = harness({ transactional })
    const { endpoint } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1", { id: "o1" }, "t2"))
    expect(h.queue.jobs).toHaveLength(0)
    await h.webhooks.publisher.publish(h.envelope("m2"))
    const delivery = (await h.call("deliveries.list", { endpointId: endpoint.id })).rows[0]
    for (const [action, input] of [["endpoints.get", { id: endpoint.id }], ["endpoints.update", { id: endpoint.id, description: "x" }], ["endpoints.pause", { id: endpoint.id }], ["endpoints.resume", { id: endpoint.id }], ["endpoints.rotate-secret", { id: endpoint.id }], ["endpoints.delete", { id: endpoint.id }], ["endpoints.test", { id: endpoint.id }], ["deliveries.list", { endpointId: endpoint.id }], ["deliveries.get", { id: delivery.id }], ["deliveries.replay", { id: delivery.id }], ["deliveries.replay-range", { endpointId: endpoint.id, from: "2029-01-01", to: "2031-01-01" }]] as const) {
      await expect(h.call(action, input, "t2"), action).rejects.toBeInstanceOf(NotFoundError)
    }
    expect((await h.call("endpoints.list", {}, "t2")).rows).toEqual([])
  })

  it("refuses what the authorizer denies and changes nothing", async () => {
    const h = harness({ transactional, allow: false })
    await expect(create(h)).rejects.toBeInstanceOf(ForbiddenError)
    expect(await h.store.listEndpoints("t1", { limit: 10 })).toEqual([])
  })

  it("retries with backoff, honours a bounded Retry-After, and fails at the maximum", async () => {
    const h = harness({ transactional, answers: [500, { status: 429, retryAfter: "600" }, { status: 503, retryAfter: "999999" }, new WebhookTransportError("timeout", "t")], policy: { maxAttempts: 4 } })
    const { endpoint } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    const [row] = (await h.call("deliveries.list", { endpointId: endpoint.id })).rows
    expect(row).toMatchObject({ status: "failed", attempts: 4 })
    expect(row.history.map((entry: { errorClass: string }) => entry.errorClass)).toEqual(["http_error", "throttled", "throttled", "timeout"])
    expect(h.queue.jobs.slice(1).map((job) => job.job.runAt!.getTime() - h.now().getTime())).toEqual([5_000, 600_000, 3_600_000])
    expect(new Set(h.sent.map((request) => request.headers["webhook-id"])).size).toBe(1)
  })

  it("disables an endpoint on 410 and pauses it after consecutive failures, audited", async () => {
    const gone = harness({ transactional, answers: [410] })
    const first = (await create(gone)).endpoint
    await gone.webhooks.publisher.publish(gone.envelope("m1"))
    await gone.drain()
    expect(await gone.call("endpoints.get", { id: first.id })).toMatchObject({ status: "disabled" })
    expect(gone.queue.jobs).toHaveLength(1)
    expect(gone.recorded().map((record) => record.action)).toContain("webhooks.endpoints.auto-disable")
    await gone.webhooks.publisher.publish(gone.envelope("m2"))
    expect((await gone.call("deliveries.list", { endpointId: first.id })).rows).toHaveLength(1)

    const h = harness({ transactional, answers: [500, 500, 500], policy: { autoPauseAfter: 2 } })
    const { endpoint } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    expect(h.sent).toHaveLength(2)
    expect(await h.call("endpoints.get", { id: endpoint.id })).toMatchObject({ status: "paused", consecutiveFailures: 2 })
    expect(h.recorded().map((record) => record.action)).toContain("webhooks.endpoints.auto-pause")
    await h.webhooks.publisher.publish(h.envelope("m2"))
    await h.drain()
    expect((await h.call("deliveries.list", { endpointId: endpoint.id })).rows.map((row: { status: string }) => row.status)).toEqual(["skipped", "skipped"])
    expect(await h.call("endpoints.resume", { id: endpoint.id })).toMatchObject({ status: "active", consecutiveFailures: 0 })
    await h.call("deliveries.replay-range", { endpointId: endpoint.id, from: "2029-01-01", to: "2031-01-01", status: "skipped" })
    await h.drain()
    expect((await h.call("deliveries.list", { endpointId: endpoint.id })).rows.map((row: { status: string }) => row.status)).toEqual(["succeeded", "succeeded"])
  })

  it("replays with the same id and a new timestamp", async () => {
    const h = harness({ transactional })
    const { endpoint, secret } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    h.advance(10_000)
    const [row] = (await h.call("deliveries.list", { endpointId: endpoint.id })).rows
    await h.call("deliveries.replay", { id: row.id })
    await h.drain()
    expect(h.sent[1]!.headers["webhook-id"]).toBe(h.sent[0]!.headers["webhook-id"])
    expect(Number(h.sent[1]!.headers["webhook-timestamp"]) - Number(h.sent[0]!.headers["webhook-timestamp"])).toBe(10)
    expect(verify(h, 1, secret)).not.toBeNull()
    expect(h.recorded().map((record) => record.action)).toContain("webhooks.deliveries.replay")
  })

  it("sends a test event", async () => {
    const h = harness({ transactional })
    const { endpoint } = await create(h)
    await h.call("endpoints.test", { id: endpoint.id })
    await h.drain()
    expect(JSON.parse(h.sent[0]!.body).type).toBe("webhooks.test")
  })
})

describe("webhook delivery under crashes and races", () => {
  it("sends again with the same id after a crash between the send and the write", async () => {
    const h = harness()
    await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    const real = h.store.updateDelivery
    h.store.updateDelivery = async () => { throw new Error("crash") }
    await expect(h.run(0)).rejects.toThrow("crash")
    h.store.updateDelivery = real
    await h.run(0)
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.headers["webhook-id"]).toBe(h.sent[0]!.headers["webhook-id"])
  })

  it("enqueues the next attempt again after a crash between the write and the enqueue, without sending", async () => {
    const h = harness({ answers: [500] })
    await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.run(0)
    h.queue.jobs.splice(1)
    await h.run(0)
    expect(h.sent).toHaveLength(1)
    expect(h.queue.jobs).toHaveLength(2)
  })

  it("does nothing for a job of an old generation, a finished delivery or a deleted endpoint", async () => {
    const h = harness()
    const { endpoint } = await create(h)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.run(0)
    await h.run(0)
    expect(h.sent).toHaveLength(1)
    await h.call("endpoints.delete", { id: endpoint.id })
    await h.run(0)
    expect(h.sent).toHaveLength(1)
  })

  it("records a secret that cannot be opened without sending", async () => {
    const h = harness({ policy: { maxAttempts: 1 } })
    const { endpoint } = await create(h)
    const stored = (await h.store.getEndpoint("t1", endpoint.id))!
    await h.store.updateEndpoint({ ...stored, secrets: [{ sealed: "xdoc1.bad", createdAt: stored.createdAt }], version: 2 }, 1)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    expect(h.sent).toHaveLength(0)
    expect((await h.call("deliveries.list", { endpointId: endpoint.id })).rows[0].history[0].errorClass).toBe("secret_unavailable")
  })

  it("stops signing with a rotated secret after the overlap", async () => {
    const h = harness()
    const { endpoint, secret } = await create(h)
    const rotated = await h.call("endpoints.rotate-secret", { id: endpoint.id, overlapSeconds: 60 })
    await h.call("endpoints.test", { id: endpoint.id })
    await h.drain()
    expect([verify(h, 0, secret), verify(h, 0, rotated.secret)]).not.toContain(null)
    h.advance(61_000)
    await h.call("endpoints.test", { id: endpoint.id })
    await h.drain()
    expect(verify(h, 1, secret)).toBeNull()
    expect(verify(h, 1, rotated.secret)).not.toBeNull()
  })

  it("validates input fail closed", async () => {
    const h = harness()
    for (const input of [null, [], { url: "http://example.com", eventTypes: ["order.created"] }, { url: "https://10.0.0.1/", eventTypes: ["order.created"] }, { url: "https://example.com", eventTypes: ["nope"] }, { url: "https://example.com", eventTypes: [] }, { url: "https://example.com", eventTypes: ["order.created"], tenantId: "t2" }]) {
      await expect(h.call("endpoints.create", input)).rejects.toBeInstanceOf(ValidationError)
    }
    const { endpoint } = await create(h)
    await expect(h.call("deliveries.list", { endpointId: endpoint.id, limit: 101 })).rejects.toBeInstanceOf(ValidationError)
    await expect(h.call("deliveries.list", { endpointId: endpoint.id, status: "x" })).rejects.toBeInstanceOf(ValidationError)
    await h.call("endpoints.pause", { id: endpoint.id })
    await expect(h.call("endpoints.test", { id: endpoint.id })).rejects.toBeInstanceOf(ConflictError)
    expect(() => resolveWebhookPolicy({ maxAttempts: 21 })).toThrow()
    expect(parseRetryAfter("Tue, 01 Jan 2030 00:00:30 GMT", new Date("2030-01-01T00:00:00Z"))).toBe(30_000)
    expect(parseRetryAfter("soon", new Date())).toBeUndefined()
  })

  it("limits endpoints per tenant and ignores undeclared and filtered events", async () => {
    const h = harness({ policy: { maxEndpointsPerTenant: 1 } })
    await create(h)
    await expect(create(h)).rejects.toBeInstanceOf(ConflictError)
    await h.webhooks.publisher.publish(h.envelope("m1", { id: "o1", hidden: true }))
    await h.webhooks.publisher.publish(h.envelope("m2", { id: "o1" }, "t1", "other.event"))
    expect(h.queue.jobs).toHaveLength(0)
  })
})

describe("webhook management in one batch (a store that joins no transaction)", () => {
  const create = { url: "https://example.com/h", eventTypes: ["order.created"] }

  it("changes nothing when the audit record cannot be written", async () => {
    const h = harness()
    const faults = (h.persistence as unknown as { fault: { audit: boolean } }).fault
    const { endpoint } = await h.call("endpoints.create", create)
    const before = await h.store.getEndpoint("t1", endpoint.id)
    faults.audit = true
    await expect(h.call("endpoints.create", create)).rejects.toThrow("audit insert failed")
    await expect(h.call("endpoints.update", { id: endpoint.id, description: "new" })).rejects.toThrow("audit insert failed")
    await expect(h.call("endpoints.rotate-secret", { id: endpoint.id })).rejects.toThrow("audit insert failed")
    await expect(h.call("endpoints.delete", { id: endpoint.id })).rejects.toThrow("audit insert failed")
    expect(await h.store.getEndpoint("t1", endpoint.id)).toEqual(before)
    expect(await h.store.listEndpoints("t1", { limit: 10 })).toHaveLength(1)
  })

  it("refuses a write on a version that moved", async () => {
    const h = harness()
    const { endpoint } = await h.call("endpoints.create", create)
    const stale = (await h.store.getEndpoint("t1", endpoint.id))!
    await h.call("endpoints.pause", { id: endpoint.id })
    const get = h.store.getEndpoint
    h.store.getEndpoint = async () => stale
    await expect(h.call("endpoints.update", { id: endpoint.id, description: "lost" })).rejects.toThrow(/matched no row/)
    h.store.getEndpoint = get
    expect(await h.call("endpoints.get", { id: endpoint.id })).toMatchObject({ description: "", status: "paused" })
  })

  it.each([true, false])("recovers a replay whose enqueue was lost after the commit by replaying again (transactional: %s)", async (transactional) => {
    const h = harness({ transactional })
    const { endpoint } = await h.call("endpoints.create", create)
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    const [row] = (await h.call("deliveries.list", { endpointId: endpoint.id })).rows
    const enqueue = h.queue.store.enqueue
    h.queue.store.enqueue = async () => { throw new Error("queue down") }
    await expect(h.call("deliveries.replay", { id: row.id })).rejects.toThrow("queue down")
    h.queue.store.enqueue = enqueue
    expect(await h.call("deliveries.get", { id: row.id })).toMatchObject({ status: "pending", attempts: 0 })
    await h.call("deliveries.replay-range", { endpointId: endpoint.id, from: "2000-01-01T00:00:00Z", to: "2999-01-01T00:00:00Z", status: "pending" })
    await h.drain()
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.headers["webhook-id"]).toBe(row.id)
    expect(await h.call("deliveries.get", { id: row.id })).toMatchObject({ status: "succeeded" })
  })
})
