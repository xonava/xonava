import { describe, expect, it } from "vitest"
import { resolveWebhookPolicy, parseRetryAfter, webhookDeliveryId, createWebhookDeliveryJob } from "../delivery"
import { createInMemoryWebhookStore } from "../inMemoryStore"
import { createWebhookReceiver } from "../receiver"
import { generateWebhookSecret, signWebhook, standardWebhookVerifier } from "../signature"
import type { WebhookDeliveryRecord, WebhookEndpointRecord } from "../types"
import { harness, requestFor } from "./fixtures"

const secretOf = (bytes: number) => `whsec_${btoa("k".repeat(bytes))}`
const now = new Date("2030-01-01T00:00:00.000Z")
const at = Math.floor(now.getTime() / 1000)

describe("signature boundaries", () => {
  const sign = (over: Partial<Parameters<typeof signWebhook>[0]> = {}) => signWebhook({ id: "a", timestamp: at, body: "b", secrets: [secretOf(32)], ...over })
  const verify = (headers: Record<string, string>, secrets = [secretOf(32)], toleranceMs = 300_000) =>
    standardWebhookVerifier.verify({ headers: new Headers(headers), body: new TextEncoder().encode("b"), secrets, now, toleranceMs })

  it("takes secrets of 16 to 64 bytes only, without naming the value", () => {
    for (const bytes of [16, 64]) expect(sign({ secrets: [secretOf(bytes)] })["webhook-signature"]).toMatch(/^v1,/)
    for (const bad of [secretOf(15), secretOf(65), btoa("k".repeat(32)), "whsec_", `whsec_!${btoa("k".repeat(32))}`, `${secretOf(32)}!`, "whsec_A", 5 as never]) {
      expect(() => sign({ secrets: [bad] })).toThrow(/secret is not usable/)
    }
  })

  it("refuses ids, timestamps and secret counts outside their bounds", () => {
    expect(sign({ id: "x".repeat(255) })["webhook-id"]).toHaveLength(255)
    for (const id of ["", "x".repeat(256), "a b", "a.b", "é"]) expect(() => sign({ id }), id).toThrow(/message id/)
    expect(sign({ timestamp: 0 })["webhook-timestamp"]).toBe("0")
    for (const timestamp of [-1, 1.5, Number.NaN]) expect(() => sign({ timestamp })).toThrow(/whole seconds/)
    expect(sign({ secrets: Array(16).fill(secretOf(32)) })["webhook-signature"]!.split(" ")).toHaveLength(16)
    for (const secrets of [[], Array(17).fill(secretOf(32))]) expect(() => sign({ secrets })).toThrow(/1 to 16/)
  })

  it("verifies at the edge of the tolerance and refuses malformed headers", () => {
    for (const offset of [-300, 300]) expect(verify(sign({ timestamp: at + offset }))).toEqual({ messageId: "a" })
    for (const offset of [-301, 301]) expect(verify(sign({ timestamp: at + offset }))).toBeNull()
    const good = sign()
    const signature = good["webhook-signature"]!
    for (const change of [{ "webhook-id": "" }, { "webhook-id": "a.b" }, { "webhook-id": "a,a" }, { "webhook-timestamp": "" }, { "webhook-timestamp": `${at}x` }, { "webhook-timestamp": `x${at}` }, { "webhook-signature": "" }, { "webhook-signature": `${signature} junk` }, { "webhook-signature": `${signature}, ${signature}` }, { "webhook-signature": Array(17).fill(signature).join(" ") }, { "webhook-signature": signature.slice(0, -2) }, { "webhook-signature": `${signature}A` }]) {
      expect(verify({ ...good, ...change }), JSON.stringify(change)).toBeNull()
    }
    expect(verify({ ...good, "webhook-signature": Array(16).fill(signature).join(" ") })).toEqual({ messageId: "a" })
    expect(verify({ ...good, "webhook-signature": `v2,AAAA ${signature}` })).toEqual({ messageId: "a" })
  })
})

describe("receiver boundaries", () => {
  const idempotency = { acquire: async () => ({ outcome: "acquired" as const, token: "t" }), renew: async () => {}, complete: async () => {}, abandon: async () => {}, markCommittedInTransaction: async () => {} }
  const operation = { key: "in.receive", kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, atomicity: { kind: "standard" as const, mode: "required" as const }, authorization: { authorize: async () => ({ allowed: false }) }, execute: () => ({}) }
  const base = () => ({ source: "s", secrets: () => [secretOf(32)], operation, environment: {} as never, identity: () => requestFor("t1", "in.receive"), idempotency: idempotency as never, now: () => now })
  const make = (over: object) => () => createWebhookReceiver({ ...base(), ...over })

  it("refuses a configuration it could not keep its promises with", () => {
    expect(make({})).not.toThrow()
    expect(make({ source: "x".repeat(100) })).not.toThrow()
    for (const source of ["x".repeat(101), "a b", "a\n", 5]) expect(make({ source }), String(source)).toThrow(/source name/)
    for (const over of [{ identity: undefined }, { secrets: undefined }]) expect(make(over)).toThrow(/system identity/)
    expect(make({ environment: { request: {} } })).toThrow(/must not carry a request/)
    for (const over of [{ toleranceMs: 1_000 }, { toleranceMs: 86_400_000 }, { maxBodyBytes: 1 }, { maxBodyBytes: 67_108_864 }]) expect(make(over)).not.toThrow()
    for (const toleranceMs of [999, 86_400_001, Number.POSITIVE_INFINITY]) expect(make({ toleranceMs })).toThrow(/toleranceMs must be a whole number from 1000 to 86400000 \(default 300000\)/)
    for (const maxBodyBytes of [0, 1.5, 67_108_865]) expect(make({ maxBodyBytes })).toThrow(/maxBodyBytes must be a whole number from 1 to 67108864 \(default 262144\)/)
    expect(make({ operation: { ...operation, atomicity: { kind: "standard", mode: "optional" } } })).toThrow(/receipt/)
    const batch = { ...idempotency, markCommittedInTransaction: undefined, createCommitBatchItem: () => ({}) }
    const environment = (atomicBatchIdempotency: boolean) => ({ persistence: { capabilities: { atomicBatchIdempotency } } })
    expect(make({ idempotency: batch, environment: environment(true), operation: { ...operation, atomicBatch: { prepare: () => ({ commands: [] }) } } })).not.toThrow()
    expect(make({ idempotency: batch, environment: environment(false), operation: { ...operation, atomicBatch: { prepare: () => ({ commands: [] }) } } })).toThrow(/receipt/)
    expect(make({ idempotency: batch, environment: environment(true) })).toThrow(/receipt/)
  })

  const post = (body: string, headers: Record<string, string> = {}) => new Request("https://a.example/h", { method: "POST", body, headers })
  const signed = (body: string, id = "m") => post(body, signWebhook({ id, timestamp: at, body, secrets: [secretOf(32)] }))
  const read = async (response: Response) => [response.status, await response.json(), response.headers.get("cache-control"), response.headers.get("content-type")]

  it("limits the body by what arrives and by what is declared, and labels its answers", async () => {
    const receiver = createWebhookReceiver({ ...base(), maxBodyBytes: 4 })
    expect((await receiver.receive(post("1234"))).status).toBe(401)
    expect(await read(await receiver.receive(post("12345")))).toEqual([413, { error: "the body is too large" }, "no-store", "application/json"])
    expect((await receiver.receive(post("1", { "content-length": "5" }))).status).toBe(413)
    expect((await receiver.receive(new Request("https://a.example/h", { method: "POST" }))).status).toBe(401)
    const get = await receiver.receive(new Request("https://a.example/h"))
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"])
  })

  it("keeps the bytes of a body that arrives in pieces", async () => {
    const seen: string[] = []
    const receiver = createWebhookReceiver({ ...base(), verifier: { verify: ({ body }) => { seen.push(new TextDecoder().decode(body)); return null } } })
    const stream = new ReadableStream({ start(controller) { for (const part of ["ab", "cd", "e"]) controller.enqueue(new TextEncoder().encode(part)); controller.close() } })
    await receiver.receive(new Request("https://a.example/h", { method: "POST", body: stream, duplex: "half" } as RequestInit))
    expect(seen).toEqual(["abcde"])
  })

  it("takes a verifier's message id of 1 to 255 characters and reports what throws", async () => {
    for (const [messageId, status] of [["", 401], ["x".repeat(256), 401], ["x".repeat(255), 400]] as const) {
      const receiver = createWebhookReceiver({ ...base(), verifier: { verify: () => ({ messageId }) } })
      expect((await receiver.receive(post("not json"))).status).toBe(status)
    }
    const errors: unknown[] = []
    const onError = (error: unknown) => errors.push(error)
    await createWebhookReceiver({ ...base(), onError, verifier: { verify: () => { throw new Error("v") } } }).receive(post("{}"))
    await createWebhookReceiver({ ...base(), onError, secrets: () => { throw new Error("s") } }).receive(post("{}"))
    expect(errors.map((error) => (error as Error).message)).toEqual(["v", "s"])
  })

  it("answers each reservation outcome, and reports a release that fails", async () => {
    const answerFor = async (outcome: string) => createWebhookReceiver({ ...base(), idempotency: { ...idempotency, acquire: async () => ({ outcome }) } as never }).receive(signed("{}"))
    for (const outcome of ["replay", "business-committed"]) expect(await read(await answerFor(outcome))).toMatchObject([200, { status: "duplicate" }, "no-store", "application/json"])
    const busy = await answerFor("in-progress")
    expect([busy.status, busy.headers.get("retry-after"), await busy.json()]).toEqual([409, "5", { error: "the message is being handled" }])
    expect(await read(await answerFor("conflict"))).toMatchObject([409, { error: "the message id was used for a different body" }, "no-store", "application/json"])

    const errors: string[] = []
    const failing = createWebhookReceiver({ ...base(), onError: (error) => errors.push((error as Error).message), environment: {} as never, idempotency: { ...idempotency, abandon: async () => { throw new Error("release") } } as never, identity: () => requestFor("t1", "in.receive") })
    expect((await failing.receive(signed("{}"))).status).toBe(500)
    expect(errors).toHaveLength(2)
    expect(errors[1]).toBe("release")
  })

  it("scopes a reservation by tenant and source, and fingerprints the bytes", async () => {
    const seen: Array<{ scope: string; key: string; fingerprint: string }> = []
    const record = { ...idempotency, acquire: async (request: (typeof seen)[number]) => { seen.push(request); return { outcome: "replay" as const } } }
    for (const [tenant, source, body] of [["t1", "s", "{}"], ["t2", "s", "{}"], ["t1", "other", "{}"], ["t1", "s", "[]"]] as const) {
      await createWebhookReceiver({ ...base(), source, identity: () => requestFor(tenant, "in.receive"), idempotency: record as never }).receive(signed(body))
    }
    expect(new Set(seen.slice(0, 3).map((entry) => entry.scope)).size).toBe(3)
    expect(seen[0]!.scope).toMatch(/^xonava\.webhook:[0-9a-f]{64}$/)
    expect(seen[3]!.scope).toBe(seen[0]!.scope)
    expect(seen[3]!.fingerprint).not.toBe(seen[0]!.fingerprint)
    expect(seen[0]!.key).toBe("m")
  })
})

describe("delivery boundaries", () => {
  it("validates the policy", () => {
    expect(resolveWebhookPolicy()).toEqual({ maxAttempts: 8, delayMs: 5000, backoffMultiplier: 4, maxDelayMs: 21_600_000, maxRetryAfterMs: 3_600_000, autoPauseAfter: 20, timeoutMs: 15_000, maxEndpointsPerTenant: 20 })
    expect(Object.isFrozen(resolveWebhookPolicy())).toBe(true)
    expect(resolveWebhookPolicy({ maxAttempts: 20, maxEndpointsPerTenant: 100, delayMs: 1 })).toMatchObject({ maxAttempts: 20, maxEndpointsPerTenant: 100, delayMs: 1 })
    for (const delayMs of [0, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => resolveWebhookPolicy({ delayMs })).toThrow(/delayMs must be/)
    for (const maxAttempts of [21, 1.5]) expect(() => resolveWebhookPolicy({ maxAttempts })).toThrow(/maxAttempts must be a whole/)
    for (const maxEndpointsPerTenant of [101, 1.5]) expect(() => resolveWebhookPolicy({ maxEndpointsPerTenant })).toThrow(/maxEndpointsPerTenant must be/)
  })

  it("reads Retry-After as seconds or a date", () => {
    expect(parseRetryAfter(undefined, now)).toBeUndefined()
    expect(parseRetryAfter(" 7 ", now)).toBe(7000)
    expect(parseRetryAfter("soon", now)).toBeUndefined()
    expect(parseRetryAfter("Tue, 01 Jan 2030 00:00:09 GMT", now)).toBe(9000)
    expect(parseRetryAfter("Mon, 31 Dec 2029 00:00:00 GMT", now)).toBe(0)
  })

  it("makes delivery ids that sort by time and carry only letters and digits", () => {
    const id = webhookDeliveryId(new Date(1), "ab-c.d".repeat(20))
    expect(id).toBe(`whd_000000001${"abcd".repeat(10)}`)
    expect(webhookDeliveryId(new Date(2), "a") > id).toBe(true)
  })

  it("records status, duration and error class of each attempt, and waits as told with a bound", async () => {
    const h = harness({ answers: [{ status: 429, retryAfter: "100000" }, { status: 503, retryAfter: "1" }, 302, new Error("x"), 204], policy: { delayMs: 1000, backoffMultiplier: 2, maxRetryAfterMs: 60_000 } })
    const { endpoint } = await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
    await h.webhooks.publisher.publish(h.envelope("m1"))
    await h.drain()
    const [row] = (await h.call("deliveries.list", { endpointId: endpoint.id })).rows
    expect(row.history.map((entry: { status?: number; errorClass?: string }) => [entry.status, entry.errorClass])).toEqual([[429, "throttled"], [503, "throttled"], [302, "redirect"], [undefined, "network"], [204, undefined]])
    expect(row.history.map((entry: { attempt: number; durationMs: number }) => [entry.attempt, entry.durationMs])).toEqual([[1, 0], [2, 0], [3, 0], [4, 0], [5, 0]])
    expect(h.queue.jobs.map((job) => (job.job.runAt === undefined ? 0 : job.job.runAt.getTime() - h.now().getTime()))).toEqual([0, 60_000, 2000, 4000, 8000])
    expect(h.sent[0]!.headers).toMatchObject({ "content-type": "application/json", "user-agent": "xonava-webhooks" })
    expect(h.sent[0]!.timeoutMs).toBe(15_000)
  })

  it("refuses a malformed job and a run outside a tenant", async () => {
    const definition = createWebhookDeliveryJob({} as never)
    for (const payload of [null, {}, { deliveryId: 1, generation: 1, attempt: 1 }, { deliveryId: "d", generation: 1.5, attempt: 1 }, { deliveryId: "d", generation: 1 }]) expect(() => definition.decodePayload(payload), JSON.stringify(payload)).toThrow(/malformed/)
    expect(definition.decodePayload({ deliveryId: "d", generation: 1, attempt: 2, extra: 1 })).toEqual({ deliveryId: "d", generation: 1, attempt: 2 })
    await expect(definition.execute({ payload: { deliveryId: "d", generation: 1, attempt: 1 }, executionScope: { kind: "platform", platformKey: "p" } } as never)).rejects.toThrow(/tenant scope/)
  })

  it("refuses an event id that does not fit its column and a body that is too large", async () => {
    const h = harness()
    await h.call("endpoints.create", { url: "https://example.com/h", eventTypes: ["order.created"] })
    await expect(h.webhooks.publisher.publish(h.envelope("m".repeat(256)))).rejects.toThrow(/255/)
    await h.webhooks.publisher.publish(h.envelope("m".repeat(255)))
    await expect(h.webhooks.publisher.publish(h.envelope("big", { id: "x".repeat(262_144) }))).rejects.toThrow(/exceeds 262144/)
  })
})

describe("management input and views", () => {
  const create = { url: "https://example.com/h", eventTypes: ["order.created"] }

  it("names each refused input", async () => {
    const h = harness()
    const { endpoint } = await h.call("endpoints.create", create)
    const id = endpoint.id
    const window = { endpointId: id, from: "2000-01-01T00:00:00Z", to: "2999-01-01T00:00:00Z" }
    const cases: Array<[Parameters<typeof h.call>[0], unknown, RegExp]> = [
      ["endpoints.create", [], /must be an object/], ["endpoints.create", "x", /must be an object/],
      ["endpoints.create", { ...create, extra: 1 }, /Unknown field: extra/], ["endpoints.create", { ...create, url: "ftp://x" }, /URL is refused/],
      ["endpoints.create", { ...create, eventTypes: [] }, /1 to 100 event types/], ["endpoints.create", { ...create, eventTypes: "order.created" }, /1 to 100 event types/],
      ["endpoints.create", { ...create, eventTypes: Array(101).fill("order.created") }, /1 to 100 event types/], ["endpoints.create", { ...create, eventTypes: ["nope"] }, /Unknown event type: nope/],
      ["endpoints.create", { ...create, description: 1 }, /description must be/], ["endpoints.create", { ...create, description: "d".repeat(501) }, /description must be/],
      ["endpoints.get", {}, /id must be a string/], ["endpoints.get", { id: "" }, /id must be a string/], ["endpoints.get", { id: "x".repeat(201) }, /id must be a string/],
      ["endpoints.list", { limit: 0 }, /limit must be/], ["endpoints.list", { limit: 101 }, /limit must be/], ["endpoints.list", { limit: "1" }, /limit must be/],
      ["endpoints.rotate-secret", { id, overlapMs: -1 }, /overlapMs/], ["endpoints.rotate-secret", { id, overlapMs: 604_800_001 }, /overlapMs/],
      ["deliveries.list", { endpointId: id, status: "lost" }, /status must be/], ["deliveries.list", { endpointId: id, from: "no" }, /from must be a date/],
      ["deliveries.replay-range", { endpointId: id }, /from must be/], ["deliveries.replay-range", { ...window, to: undefined }, /to must be/],
      ["endpoints.delete", { id: "whe_none" }, /not found/], ["deliveries.get", { id: "whd_none" }, /delivery not found/],
    ]
    for (const [action, input, message] of cases) await expect(h.call(action, input), `${action} ${JSON.stringify(input)?.slice(0, 80)}`).rejects.toThrow(message)
    expect((await h.call("endpoints.create", { ...create, description: "d".repeat(500), eventTypes: ["order.created", "order.created"] })).endpoint).toMatchObject({ eventTypes: ["order.created"] })
  })

  it("shows exactly the public fields and pages by id", async () => {
    const h = harness()
    const first = (await h.call("endpoints.create", create)).endpoint
    const second = (await h.call("endpoints.create", create)).endpoint
    expect(Object.keys(first).sort()).toEqual(["consecutiveFailures", "createdAt", "description", "eventTypes", "id", "signingSecrets", "status", "updatedAt", "url"])
    expect(first.id).toMatch(/^whe_[a-zA-Z0-9]+$/)
    expect(await h.call("endpoints.list", { limit: 1 })).toMatchObject({ rows: [{ id: first.id }], nextCursor: first.id })
    expect(await h.call("endpoints.list", { limit: 5, after: first.id })).toMatchObject({ rows: [{ id: second.id }], nextCursor: null })
    expect(await h.call("endpoints.pause", { id: first.id })).toMatchObject({ status: "paused", statusReason: "paused by a user" })
    await expect(h.call("endpoints.test", { id: first.id })).rejects.toThrow(/endpoint is paused/)
    const resumed = await h.call("endpoints.resume", { id: first.id })
    expect(resumed.status).toBe("active")
    expect(resumed).not.toHaveProperty("statusReason")
  })

  it("keeps at most four live secrets and drops expired ones", async () => {
    const h = harness()
    const { endpoint } = await h.call("endpoints.create", create)
    const counts: number[] = []
    for (let index = 0; index < 5; index++) counts.push((await h.call("endpoints.rotate-secret", { id: endpoint.id })).endpoint.signingSecrets)
    expect(counts).toEqual([2, 3, 4, 4, 4])
    expect((await h.call("endpoints.rotate-secret", { id: endpoint.id, overlapMs: 0 })).endpoint.signingSecrets).toBe(1)
    expect((await h.call("endpoints.rotate-secret", { id: endpoint.id })).endpoint.signingSecrets).toBe(2)
    h.advance(86_400_000)
    expect((await h.call("endpoints.get", { id: endpoint.id })).signingSecrets).toBe(1)
  })

  it("pages deliveries and replays one page of a range", async () => {
    const h = harness()
    const { endpoint } = await h.call("endpoints.create", create)
    for (const id of ["a", "b"]) await h.webhooks.publisher.publish(h.envelope(id))
    const sent = await h.call("endpoints.test", { id: endpoint.id })
    expect(sent).toMatchObject({ eventType: "webhooks.test", status: "pending" })
    expect(JSON.parse(sent.body)).toEqual({ type: "webhooks.test", timestamp: h.now().toISOString(), data: {} })
    expect(sent.eventId).toMatch(/^test:/)
    await h.drain()
    const page = await h.call("deliveries.list", { endpointId: endpoint.id, limit: 2 })
    expect(page.nextCursor).toBe(page.rows[1].id)
    expect(page.rows[0]).not.toHaveProperty("body")
    expect(page.rows[0]).not.toHaveProperty("tenantId")
    expect((await h.call("deliveries.list", { endpointId: endpoint.id, after: page.nextCursor })).rows).toHaveLength(1)
    expect((await h.call("deliveries.list", { endpointId: endpoint.id, status: "failed" })).rows).toEqual([])
    const window = { endpointId: endpoint.id, from: "2030-01-01T00:00:00Z", to: "2030-01-01T00:00:01Z" }
    const one = await h.call("deliveries.replay-range", { ...window, limit: 2 })
    expect(one).toEqual({ replayed: 2, nextCursor: page.rows[1].id })
    expect(await h.call("deliveries.replay-range", { ...window, after: one.nextCursor })).toEqual({ replayed: 1, nextCursor: null })
    expect(await h.call("deliveries.get", { id: sent.id })).toMatchObject({ generation: 2, attempts: 0, status: "pending" })
    expect(h.recorded().map((record) => [record.action, record.resourceType]).at(-1)).toEqual(["webhooks.deliveries.replay-range", "webhook-delivery"])
  })
})

describe("the in-memory store", () => {
  const endpoint = (over: Partial<WebhookEndpointRecord> = {}): WebhookEndpointRecord => ({ id: "e1", tenantId: "t1", url: "https://example.com/", description: "", eventTypes: ["a"], status: "active", secrets: [], consecutiveFailures: 0, version: 1, createdAt: "1", updatedAt: "1", ...over })
  const delivery = (id: string, over: Partial<WebhookDeliveryRecord> = {}): WebhookDeliveryRecord => ({ id, tenantId: "t1", endpointId: "e1", eventId: id, eventType: "a", body: "{}", status: "succeeded", attempts: 1, generation: 1, history: [], createdAt: "2", updatedAt: "2", ...over })

  it("keeps endpoints by tenant, version and copy", async () => {
    const store = createInMemoryWebhookStore()
    expect(store.bind!({} as never)).toBe(store)
    for (const id of ["e2", "e1"]) await store.insertEndpoint(endpoint({ id }))
    await expect(store.insertEndpoint(endpoint())).rejects.toThrow(/duplicate/)
    await store.insertEndpoint(endpoint({ id: "e3", tenantId: "t2" }))
    expect((await store.listEndpoints("t1", { limit: 10 })).map((row) => row.id)).toEqual(["e1", "e2"])
    expect((await store.listEndpoints("t1", { limit: 1 })).map((row) => row.id)).toEqual(["e1"])
    expect((await store.listEndpoints("t1", { after: "e1", limit: 10 })).map((row) => row.id)).toEqual(["e2"])
    expect(await store.getEndpoint("t2", "e1")).toBeNull()
    expect(await store.getEndpoint("t1", "none")).toBeNull()
    expect(await store.recordEndpointOutcome("t1", "e1", false)).toBe(1)
    expect(await store.recordEndpointOutcome("t1", "e1", false)).toBe(2)
    expect(await store.updateEndpoint(endpoint({ version: 2, description: "new" }), 9)).toBe(false)
    expect(await store.updateEndpoint(endpoint({ tenantId: "t2", version: 2 }), 1)).toBe(false)
    expect(await store.updateEndpoint(endpoint({ version: 2, description: "new" }), 1)).toBe(true)
    expect(await store.getEndpoint("t1", "e1")).toMatchObject({ description: "new", consecutiveFailures: 2, version: 2 })
    expect(await store.recordEndpointOutcome("t1", "e1", true)).toBe(0)
    expect(await store.recordEndpointOutcome("t2", "e1", true)).toBeNull()
    const read = (await store.getEndpoint("t1", "e1"))!
    ;(read.eventTypes as string[]).push("b")
    expect((await store.getEndpoint("t1", "e1"))!.eventTypes).toEqual(["a"])
    await store.insertDelivery(delivery("d1"))
    expect(await store.deleteEndpoint("t2", "e1")).toBe(false)
    expect(await store.deleteEndpoint("t1", "e1")).toBe(true)
    expect(await store.getDelivery("t1", "d1")).toBeNull()
  })

  it("keeps one delivery per endpoint and event, filters, compares and prunes", async () => {
    const store = createInMemoryWebhookStore()
    expect((await store.insertDelivery(delivery("d2", { createdAt: "5" }))).created).toBe(true)
    expect(await store.insertDelivery(delivery("d9", { eventId: "d2" }))).toMatchObject({ created: false, delivery: { id: "d2" } })
    expect((await store.insertDelivery(delivery("d1", { status: "failed" }))).created).toBe(true)
    expect((await store.insertDelivery(delivery("d3", { endpointId: "e2", eventId: "d2" }))).created).toBe(true)
    await store.insertDelivery(delivery("d4", { status: "pending" }))
    await store.insertDelivery(delivery("d5", { tenantId: "t2" }))
    const ids = async (query: object) => (await store.listDeliveries("t1", { endpointId: "e1", limit: 10, ...query })).map((row) => row.id)
    expect(await ids({})).toEqual(["d1", "d2", "d4"])
    expect(await ids({ limit: 1 })).toEqual(["d1"])
    expect(await ids({ after: "d1" })).toEqual(["d2", "d4"])
    expect(await ids({ status: "failed" })).toEqual(["d1"])
    expect(await ids({ from: "5" })).toEqual(["d2"])
    expect(await ids({ to: "5" })).toEqual(["d1", "d4"])
    expect(await store.updateDelivery(delivery("d1", { attempts: 2 }), { attempts: 9, generation: 1 })).toBe(false)
    expect(await store.updateDelivery(delivery("d1", { attempts: 2 }), { attempts: 1, generation: 9 })).toBe(false)
    expect(await store.updateDelivery(delivery("d1", { tenantId: "t2" }), { attempts: 1, generation: 1 })).toBe(false)
    expect(await store.updateDelivery(delivery("d1", { attempts: 2, status: "failed" }), { attempts: 1, generation: 1 })).toBe(true)
    expect(await store.pruneDeliveries("2", 10)).toBe(0)
    expect(await store.pruneDeliveries("3", 1)).toBe(1)
    expect(await store.pruneDeliveries("9", 10)).toBe(3)
    expect(await store.getDelivery("t1", "d4")).not.toBeNull()
  })
})
