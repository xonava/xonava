import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { transactionProvider } from "../../admin/__tests__/adminFixtures"
import { encodeExecutionScopeId } from "../../domain"
import { API_KEY_AUTHENTICATION_METHOD } from "../../domain/principalRestriction"
import { ConfigurationError, CapabilityError, NotFoundError, UnauthorizedError, ValidationError } from "../../domain/errors"
import type { RequestContext } from "../../domain/requestContext"
import { createCallerContext } from "../../domain/callerContext"
import type { ClassifiedNewOutboxRecord } from "../../events/durability/outbox"
import { createEventEnvelope, type EventEnvelope } from "../../events/eventEnvelope"
import type { LiveMessage } from "../../live"
import { createOperationContext } from "../../operation/operationContext"
import { runOperation } from "../../operation/operationPipeline"
import { createSemanticTestProvider } from "../../operation/__tests__/semanticBatchTestProvider"
import type { PersistenceProvider } from "../../persistence"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan, durableProvenanceFromRequest } from "../../security"
import type { TelemetryEvent } from "../../telemetry/telemetry"
import { requestFor } from "../../webhooks/__tests__/fixtures"
import { defineNotification } from "../definition"
import { createInMemoryNotificationStore } from "../inMemoryStore"
import { NOTIFICATION_ENTITY } from "../records"
import { liveTopicKey } from "../../live"
import { createNotifications, NOTIFICATION_DELIVERY_EVENT_TYPE, NOTIFY_OPERATION_KEY, notificationId, notificationLiveTopic, type CreateNotificationsOptions, type NotifyInput } from "../service"
import type { NotificationChannelMessage, NotificationRecord, NotificationStore } from "../types"

const payload = z.object({ orderId: z.string() })
const shipped = defineNotification({ type: "order.shipped", version: 1, payload, channels: { inbox: "on", email: "on", sms: "off" } })
const quiet = defineNotification({ type: "digest", version: 1, payload, channels: { inbox: "off", email: "on" }, retention: { days: 2 } })
const alarm = defineNotification({ type: "alarm", version: 1, payload, channels: { inbox: "on", email: "on" }, mandatory: true })
const listed = defineNotification({ type: "listed", version: 1, payload, channels: { inbox: "on" } })
const T0 = Date.parse("2030-01-01T00:00:00.000Z")
const T1 = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })

function harness(options: Partial<CreateNotificationsOptions> & { readonly batch?: boolean; readonly deferred?: boolean } = {}) {
  const { batch = false, deferred = true, ...rest } = options
  const store = createInMemoryNotificationStore()
  const sent: NotificationChannelMessage[] = []
  const signals: { scopeId: string; messages: readonly LiveMessage[] }[] = []
  const telemetry: TelemetryEvent[] = []
  const outbox: ClassifiedNewOutboxRecord[] = []
  const failures: unknown[] = []
  let tick = 0
  let ids = 0
  const clock = { now: () => new Date(T0 + tick) }
  const port = { send: vi.fn(async (message: NotificationChannelMessage) => { sent.push(message) }) }
  const service = createNotifications({
    definitions: [shipped, quiet, alarm, listed], store, channels: { email: port, sms: port }, clock, id: () => `u${(ids++).toString().padStart(4, "0")}`,
    live: { publish: async (scopeId, messages) => { signals.push({ scopeId, messages }) } }, telemetry: { emit: (event) => { telemetry.push(event) } }, ...rest,
  })
  const provider = batch ? createSemanticTestProvider() : transactionProvider()
  const request = (tenant = "t1", actor = "user-1") => requestFor(tenant, "r", actor)
  const environment = (context: RequestContext | null) => createOperationContext({
    persistence: provider as PersistenceProvider, runtimeCapabilities: { deferredExecution: deferred, cache: false }, clock, ...(context === null ? { requireMutationPlan: false } : { request: context }),
    onCommittedEffectFailure: (failure) => { failures.push(failure) },
    outboxSinkFactory: { create: () => ({ append: async (record: never) => { outbox.push(record) } }) } as never,
  })
  const allow = (context: RequestContext | null) => ({ authorize: async () => ({ allowed: true as const, ...(context === null ? {} : { plan: createUnrestrictedMutationPlan({ identity: context.identity, scope: context.scope, writableFields: new Set<string>() }) }) }) })
  const notify = (input: Partial<NotifyInput> & Record<string, unknown> = {}, context: RequestContext | null = request(), after?: () => void) => {
    const full = { type: "order.shipped", recipients: ["user-1"], payload: { orderId: "o1" }, dedupeKey: "o1", ...input } as NotifyInput
    return runOperation({
      operation: environment(context),
      definition: {
        key: "r", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow(context),
        ...(batch
          ? { atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: async ({ operation }: { operation: never }) => { await service.notify(operation, full); after?.(); return { commands: [], result: null } } }
          : { atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: never }) => { await service.notify(operation, full); after?.(); return null } }),
      } as never,
      input: {},
    })
  }
  const run = <A extends Parameters<typeof service.run>[0]>(action: A, input: unknown = {}, context = request()) => service.run(action, input, { request: context })
  const event = (id: string, channel = "email", scope = "t1", patch: Record<string, unknown> = {}) => createEventEnvelope({
    messageId: "m1", eventType: NOTIFICATION_DELIVERY_EVENT_TYPE, payloadVersion: 1, occurredAt: new Date(T0).toISOString(), scope: { kind: "tenant", tenantId: scope }, correlationId: "corr-1",
    producer: { service: "svc" }, provenance: durableProvenanceFromRequest(request(scope)), payload: { id, channel }, ...patch,
  } as never) as EventEnvelope
  return { store, service, sent, signals, telemetry, outbox, failures, port, provider, notify, run, event, request, wait: (ms: number) => { tick += ms } }
}
const rowsOf = async (h: ReturnType<typeof harness>, input: unknown = {}, context?: RequestContext) => (await h.run("list", input, context)).rows

describe("createNotifications", () => {
  const port = { send: async () => undefined }
  const make = (patch: Partial<CreateNotificationsOptions>) => () => createNotifications({ definitions: [listed], store: createInMemoryNotificationStore(), ...patch })
  it.each<[string, Partial<CreateNotificationsOptions>, RegExp]>([
    ["no definitions", { definitions: [] }, /at least one definition/],
    ["a copied definition", { definitions: [{ ...listed }] }, /not made by defineNotification/],
    ["a definition from JSON", { definitions: [JSON.parse(JSON.stringify(listed))] }, /not made by defineNotification/],
    ["a type twice", { definitions: [listed, listed] }, /defined twice/],
    ["a channel without a port", { definitions: [quiet] }, /uses channel email, which has no implementation/],
    ["a port without send", { definitions: [quiet], channels: { email: {} as never } }, /no implementation/],
    ["a port for the inbox", { channels: { inbox: port } }, /inbox channel is the framework's own/],
    ["retention of 0 days", { retentionDays: 0 }, /notification service needs a retention/],
    ["an unread limit of 0", { unreadCountLimit: 0 }, /unreadCountLimit/],
    ["an unread limit of 1001", { unreadCountLimit: 1001 }, /unreadCountLimit/],
    ["an unread limit of 1.5", { unreadCountLimit: 1.5 }, /unreadCountLimit/],
  ])("refuses %s", (_name, patch, message) => {
    expect(make(patch)).toThrow(ConfigurationError)
    expect(make(patch)).toThrow(message)
  })
  it("accepts the limits themselves", () => {
    expect(make({ unreadCountLimit: 1000, retentionDays: 3650 })).not.toThrow()
    expect(Object.isFrozen(make({ unreadCountLimit: 1 })())).toBe(true)
  })
  it("makes ids that sort by time", () => {
    const id = notificationId(new Date(T0), "8B9F-x_1")
    expect(id).toMatch(/^ntf_0[0-9a-z]{8}8b9fx1$/)
    expect(notificationId(new Date(T0 + 1), "0") > notificationId(new Date(T0), "z")).toBe(true)
    expect(notificationId(new Date(T0), "a".repeat(60))).toHaveLength(4 + 9 + 40)
    expect(createNotifications({ definitions: [listed], store: createInMemoryNotificationStore() })).toBeDefined()
  })
})

describe.each([["a transaction", false], ["a semantic batch", true]])("notify in %s", (_name, batch) => {
  /** What was written: the store of a transaction, the rows of a batch. */
  const written = async (h: ReturnType<typeof harness>, recipient = "user-1"): Promise<Record<string, unknown>[]> => batch
    ? ((h.provider as ReturnType<typeof createSemanticTestProvider>).tables[NOTIFICATION_ENTITY.name] ?? []).filter((row) => row.recipientId === recipient)
    : (await h.store.list({ scopeId: T1, tenantId: "t1", recipientId: recipient }, { folder: "inbox", unreadOnly: false, limit: 100 })) as never
  const events = (h: ReturnType<typeof harness>) => batch
    ? (h.provider as ReturnType<typeof createSemanticTestProvider>).received.flat().filter((command) => command.kind === "outbox").map((command) => (command as unknown as { record: ClassifiedNewOutboxRecord }).record)
    : h.outbox

  it("writes one row per recipient and one event per external channel", async () => {
    const h = harness({ batch })
    await h.notify({ recipients: ["user-2", "user-1", "user-2"], subject: { type: "order", id: "o1" } })
    const [row] = await written(h)
    expect(row).toMatchObject({ scopeId: T1, tenantId: "t1", recipientId: "user-1", type: "order.shipped", payloadVersion: 1, payload: '{"orderId":"o1"}', subjectType: "order", subjectId: "o1", dedupeKey: "o1", folder: "inbox", createdAt: "2030-01-01T00:00:00.000Z", readAt: null, expiresAt: "2030-04-01T00:00:00.000Z" })
    expect(Boolean(row!.unread)).toBe(true)
    expect(await written(h, "user-2")).toHaveLength(1)
    const outbox = events(h)
    expect(outbox).toHaveLength(4)
    expect(outbox.map((record) => (record.payload as { channel: string }).channel).sort()).toEqual(["email", "email", "sms", "sms"])
    const mine = outbox.find((record) => (record.payload as { id: string }).id === row!.id && (record.payload as { channel: string }).channel === "email")!
    expect(mine.payload).toEqual({ id: row!.id, channel: "email" })
    expect(JSON.stringify(mine.payload)).not.toContain("o1")
    expect(mine).toMatchObject({ idempotencyKey: `${String(row!.id)}:email`, aggregateType: "xonava.notification", producer: { service: "xonava.notifications" }, correlationId: "corr-1" })
    expect(mine).not.toHaveProperty("causationId")
  })

  it("signals the inboxes after commit, with ids only", async () => {
    const h = harness({ batch })
    await h.notify({ recipients: ["user-1", "user-2"] }, h.request(), () => { expect(h.signals).toEqual([]) })
    const [row] = await written(h)
    expect(h.signals).toHaveLength(1)
    expect(h.signals[0]!.scopeId).toBe(T1)
    expect(h.signals[0]!.messages).toEqual([{ topic: "xonava.notifications?recipient=user-1", kind: "notification", id: row!.id }, { topic: "xonava.notifications?recipient=user-2", kind: "notification", id: expect.stringMatching(/^ntf_/) }])
  })

  it("signals the others when one recipient's topic is too long for a bus", async () => {
    const h = harness({ batch })
    const long = "\u65e5".repeat(255)
    await h.notify({ recipients: [long, "a&b=c?"] })
    expect(h.signals[0]!.messages.map((message) => message.topic)).toEqual(["xonava.notifications?recipient=a%26b%3Dc%3F"])
    h.signals.length = 0
    if (!batch) await h.run("read", { id: (await rowsOf(h, {}, h.request("t1", long)))[0]!.id }, h.request("t1", long))
    expect(h.signals).toEqual([])
  })

  it("writes and signals nothing when the operation fails", async () => {
    const h = harness({ batch })
    await expect(h.notify({}, h.request(), () => { throw new Error("later step") })).rejects.toThrow("later step")
    expect(h.signals).toEqual([])
    expect(events(h)).toEqual([])
    if (batch) expect(await written(h)).toEqual([])
  })

  it("commits although the live bus fails", async () => {
    const h = harness({ batch, live: { publish: async () => { throw new Error("bus down") } } })
    await h.notify()
    expect(await written(h)).toHaveLength(1)
    expect(h.failures).toHaveLength(1)
  })

  it("respects an inbox preference and keeps the other channels", async () => {
    const h = harness({ batch })
    await h.run("preferences.set", { type: "order.shipped", channel: "inbox", enabled: false })
    await h.notify()
    expect(await rowsOf(h)).toEqual([])
    expect(events(h)).toHaveLength(2)
    expect(h.signals).toEqual([])
    await h.run("preferences.set", { type: "listed", channel: "inbox", enabled: false })
    await h.notify({ type: "listed" })
    expect(events(h)).toHaveLength(2)
    if (batch) expect((await written(h)).map((row) => row.folder)).toEqual(["none"])
  })

  it("uses the definition's default and retention, and ignores a choice against a mandatory type", async () => {
    const h = harness({ batch })
    await h.notify({ type: "digest" })
    expect(await rowsOf(h)).toEqual([])
    await h.run("preferences.set", { type: "digest", channel: "inbox", enabled: true })
    await h.notify({ type: "digest", dedupeKey: "o2" })
    expect((await written(h)).at(-1)).toMatchObject({ folder: "inbox", expiresAt: "2030-01-03T00:00:00.000Z" })
    await h.store.setPreference({ scopeId: T1, tenantId: "t1", recipientId: "user-1" }, { type: "alarm", channel: "inbox", enabled: false }, "2030-01-01T00:00:00.000Z")
    await h.notify({ type: "alarm" })
    expect((await written(h)).at(h.store && batch ? -1 : 0)).toMatchObject({ type: "alarm", folder: "inbox" })
  })

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["an unknown type", { type: "nope" }, /Unknown notification type: nope/],
    ["an unknown field", { scopeId: "tenant:t2" }, /Unknown field: scopeId/],
    ["recipients that are no list", { recipients: "user-1" }, /at most 100/],
    ["101 recipients", { recipients: Array.from({ length: 101 }, (_, index) => `u${index}`) }, /at most 100/],
    ["an empty recipient", { recipients: [""] }, /Each recipient/],
    ["a blank recipient", { recipients: ["  "] }, /Each recipient/],
    ["a recipient of 256 characters", { recipients: ["x".repeat(256)] }, /1 to 255 characters/],
    ["a recipient with half a character", { recipients: ["x\ud800"] }, /Each recipient/],
    ["a recipient with a zero character", { recipients: ["x\0"] }, /Each recipient/],
    ["a recipient that is no text", { recipients: [5] }, /Each recipient/],
    ["an empty dedupe key", { dedupeKey: "" }, /dedupeKey/],
    ["a dedupe key of 256 characters", { dedupeKey: "x".repeat(256) }, /dedupeKey/],
    ["a subject without an id", { subject: { type: "order" } }, /subject\.id/],
    ["a subject type of 129 characters", { subject: { type: "x".repeat(129), id: "1" } }, /subject\.type must be a string of 1 to 128/],
  ])("refuses %s", async (_case, input, message) => {
    const h = harness({ batch })
    await expect(h.notify(input)).rejects.toThrow(ValidationError)
    await expect(h.notify(input)).rejects.toThrow(message)
    expect(await written(h)).toEqual([])
  })

  it("refuses a payload the schema refuses", async () => {
    await expect(harness({ batch }).notify({ payload: {} })).rejects.toThrow()
  })

  it("accepts the limits, and no recipients at all", async () => {
    const h = harness({ batch })
    await h.notify({ recipients: [] })
    expect(events(h)).toEqual([])
    await h.notify({ type: "listed", recipients: ["user-1", ...Array.from({ length: 99 }, (_, index) => `u${index}`)], dedupeKey: "x".repeat(255), subject: { type: "x".repeat(128), id: "y".repeat(255) } })
    expect(await written(h)).toHaveLength(1)
  })

  it("needs a runtime that can defer work when a live bus is given, and none otherwise", async () => {
    await expect(harness({ batch, deferred: false }).notify()).rejects.toThrow(/deferredExecution/)
    const h = harness({ batch, deferred: false, live: undefined as never })
    await h.notify()
    expect(await written(h)).toHaveLength(1)
  })

  it("needs a request", async () => {
    await expect(harness({ batch }).notify({}, null)).rejects.toThrow(/request/)
  })
})

describe("notify", () => {
  it("does nothing for a repeat with the same key", async () => {
    const h = harness()
    await h.notify()
    await h.notify({ payload: { orderId: "other" } })
    expect(await rowsOf(h)).toHaveLength(1)
    expect((await rowsOf(h))[0]!.payload).toEqual({ orderId: "o1" })
    expect(h.outbox).toHaveLength(2)
    expect(h.signals).toHaveLength(1)
    await h.notify({ dedupeKey: "o2" })
    await h.notify({ type: "alarm" })
    await h.notify({}, h.request("t2"))
    expect(await rowsOf(h)).toHaveLength(3)
    expect(await rowsOf(h, {}, h.request("t2"))).toHaveLength(1)
  })

  it("adds its rows to a batch beside a plan that knows nothing of them", async () => {
    const h = harness({ batch: true })
    const context = h.request()
    const plan = createAuthorizedExecutionPlan({ identity: context.identity, scope: context.scope, action: "w", operationKind: "mutation", readableFields: new Set(["title"]), writableFields: new Set(["title"]), obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" } })
    await runOperation({
      operation: createOperationContext({ persistence: h.provider as PersistenceProvider, runtimeCapabilities: { deferredExecution: true, cache: false }, request: context, clock: { now: () => new Date(T0) } }),
      definition: { key: "r", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize: async () => ({ allowed: true, plan }) }, prepare: async ({ operation }: { operation: never }) => { await h.service.notify(operation, { type: "listed", recipients: ["user-1"], payload: { orderId: "o1" }, dedupeKey: "k" }); return { commands: [], result: { title: "x" } } } } as never,
      input: {},
    })
    expect((h.provider as ReturnType<typeof createSemanticTestProvider>).tables[NOTIFICATION_ENTITY.name]).toHaveLength(1)
  })

  it("refuses an operation it cannot commit with", async () => {
    const h = harness()
    const { bind: _bind, ...unbound } = h.store
    await expect(harness({ store: unbound as NotificationStore }).notify()).rejects.toThrow(/must commit with the work/)
    const forged = { request: h.request(), services: { clock: { now: () => new Date(T0) } }, addDurableEffect: () => undefined }
    await expect(h.service.notify(forged as never, { type: "listed", recipients: ["user-1"], payload: { orderId: "o1" }, dedupeKey: "k" })).rejects.toThrow(/must commit with the work/)
    const query = { request: h.request(), persistence: transactionProvider(), services: { clock: { now: () => new Date(T0) } } }
    await expect(h.service.notify(query as never, { type: "listed", recipients: ["user-1"], payload: { orderId: "o1" }, dedupeKey: "k" })).rejects.toThrow(/must commit with the work/)
    expect(await rowsOf(h)).toEqual([])
  })
})

describe("the inbox", () => {
  const filled = async (count: number, options: Parameters<typeof harness>[0] = {}) => {
    const h = harness(options)
    for (let index = 0; index < count; index++) { h.wait(1); await h.notify({ type: "listed", dedupeKey: `k${index}`, payload: { orderId: `o${index}` } }) }
    h.signals.length = 0
    return h
  }

  it("lists newest first, page by page", async () => {
    const h = await filled(3)
    const first = await h.run("list", { limit: 2 })
    expect(first.rows.map((row) => row.payload)).toEqual([{ orderId: "o2" }, { orderId: "o1" }])
    expect(first.nextCursor).toBe(first.rows[1]!.id)
    const second = await h.run("list", { limit: 2, after: first.nextCursor })
    expect(second.rows.map((row) => row.payload)).toEqual([{ orderId: "o0" }])
    expect(second.nextCursor).toBeNull()
    expect(first.rows[0]).toEqual({ id: expect.stringMatching(/^ntf_/), type: "listed", version: 1, payload: { orderId: "o2" }, createdAt: "2030-01-01T00:00:00.003Z", read: false, readAt: null, archived: false })
  })

  it("gives the store the tenant of the request", async () => {
    const h = harness()
    const list = vi.spyOn(h.store, "list")
    await h.service.run("list", {}, { request: h.request("t2") })
    expect(list.mock.calls[0]![0]).toEqual({ scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }), tenantId: "t2", recipientId: "user-1" })
  })

  it("shows the subject", async () => {
    const h = harness()
    await h.notify({ subject: { type: "order", id: "o1" } })
    expect((await rowsOf(h))[0]!.subject).toEqual({ type: "order", id: "o1" })
  })

  it("pages by 50 unless told otherwise", async () => {
    const h = await filled(51)
    expect(await rowsOf(h)).toHaveLength(50)
    expect(await rowsOf(h, { limit: 100 })).toHaveLength(51)
  })

  it("reads, once and for all, and signals the other tabs", async () => {
    const h = await filled(2)
    const [, older] = await rowsOf(h)
    h.wait(1000)
    expect(await h.run("read", { id: older!.id })).toEqual({ id: older!.id })
    h.wait(1000)
    await h.run("read", { id: older!.id })
    const rows = await rowsOf(h)
    expect(rows.map((row) => row.read)).toEqual([false, true])
    expect(rows[1]!.readAt).toBe("2030-01-01T00:00:01.002Z")
    expect(await rowsOf(h, { unread: true })).toHaveLength(1)
    expect(h.signals[0]).toEqual({ scopeId: T1, messages: [{ topic: liveTopicKey(notificationLiveTopic, { recipient: "user-1" }), kind: "notification", id: older!.id }] })
  })

  it("archives", async () => {
    const h = await filled(2)
    const [newer] = await rowsOf(h)
    expect(await h.run("archive", { id: newer!.id })).toEqual({ id: newer!.id })
    expect(await h.run("archive", { id: newer!.id })).toEqual({ id: newer!.id })
    expect(h.signals[0]!.messages[0]!.id).toBe(newer!.id)
    expect((await rowsOf(h)).map((row) => row.id)).not.toContain(newer!.id)
    expect(await rowsOf(h, { archived: true })).toMatchObject([{ id: newer!.id, archived: true }])
    expect(await h.run("unread-count")).toEqual({ count: 1, more: false })
  })

  it("counts up to the limit", async () => {
    const h = await filled(4, { unreadCountLimit: 3 })
    expect(await h.run("unread-count")).toEqual({ count: 3, more: true })
    await h.run("read", { id: (await rowsOf(h))[0]!.id })
    expect(await h.run("unread-count")).toEqual({ count: 3, more: false })
  })

  it("marks all up to one, and leaves what arrived later unread", async () => {
    const h = await filled(3)
    const [newest, middle] = await rowsOf(h)
    expect(await h.run("read-all", { upTo: middle!.id })).toEqual({ marked: 2, complete: true })
    expect((await rowsOf(h, { unread: true })).map((row) => row.id)).toEqual([newest!.id])
    expect(h.signals).toEqual([{ scopeId: T1, messages: [{ topic: "xonava.notifications?recipient=user-1", kind: "notification" }] }])
    expect(await h.run("read-all", { upTo: middle!.id })).toEqual({ marked: 0, complete: true })
    expect(h.signals).toHaveLength(1)
  })

  it("marks in bounded steps and says when more remain", async () => {
    const store = createInMemoryNotificationStore()
    const steps: number[] = []
    let left = 21
    const h = harness({ store: { ...store, markReadUpTo: async (_owner, _upTo, _at, limit) => { steps.push(limit); left--; return { marked: limit, more: left > 0 } } } })
    const upTo = notificationId(new Date(T0), "a")
    expect(await h.run("read-all", { upTo })).toEqual({ marked: 10_000, complete: false })
    expect(steps).toEqual(Array.from({ length: 20 }, () => 500))
    expect(await h.run("read-all", { upTo })).toEqual({ marked: 500, complete: true })
  })

  it("answers not found for another person, another tenant and an unknown id", async () => {
    const h = await filled(1)
    const { id } = (await rowsOf(h))[0]!
    for (const context of [h.request("t1", "user-2"), h.request("t2", "user-1")]) {
      expect(await rowsOf(h, {}, context)).toEqual([])
      expect(await h.run("unread-count", {}, context)).toEqual({ count: 0, more: false })
      expect(await h.run("read-all", { upTo: id }, context)).toEqual({ marked: 0, complete: true })
      await expect(h.run("read", { id }, context)).rejects.toThrow(NotFoundError)
      await expect(h.run("archive", { id }, context)).rejects.toThrow(NotFoundError)
    }
    await expect(h.run("read", { id: "ntf_000000000x" })).rejects.toThrow("Notification not found")
    expect((await rowsOf(h))[0]!.read).toBe(false)
    expect(h.signals).toEqual([])
  })

  it("keeps a notification that is not in the inbox out of reach", async () => {
    const h = harness()
    await h.notify({ type: "digest" })
    const { id } = h.outbox[0]!.payload as { id: string }
    await expect(h.run("read", { id })).rejects.toThrow(NotFoundError)
    await expect(h.run("archive", { id })).rejects.toThrow(NotFoundError)
  })

  it("refuses an anonymous caller and an unknown action", async () => {
    const h = harness()
    const context = h.request()
    const nobody = { ...context, identity: { ...context.identity, subject: { id: "anon", kind: "anonymous" } } } as unknown as RequestContext
    await expect(h.run("list", {}, nobody)).rejects.toThrow(UnauthorizedError)
    await expect(h.run("delete" as never)).rejects.toThrow(/Unknown notification action/)
  })

  it.each<[Parameters<ReturnType<typeof harness>["run"]>[0], unknown, RegExp]>([
    ["list", { recipientId: "user-2" }, /Unknown field: recipientId/], ["list", [], /must be an object/], ["list", "x", /must be an object/],
    ["list", { limit: 0 }, /1 to 100/], ["list", { limit: 101 }, /1 to 100/], ["list", { limit: 1.5 }, /1 to 100/], ["list", { limit: "5" }, /1 to 100/],
    ["list", { unread: "true" }, /unread must be true or false/], ["list", { archived: 1 }, /archived must be true or false/], ["list", { after: "x" }, /after must be the id/],
    ["unread-count", { limit: 5 }, /Unknown field/], ["read", {}, /id must be the id/], ["read", { id: "ntf_'; --" }, /id must be the id/], ["read", { id: "ntf_000000000x", scopeId: "t" }, /Unknown field/],
    ["read", { id: `ntf_${"0".repeat(50)}` }, /id must be the id/], ["read", { id: "xntf_000000000x" }, /id must be the id/],
    ["read-all", {}, /upTo must be the id/], ["read-all", { upTo: "x" }, /upTo must be the id/], ["read-all", { upTo: "ntf_000000000x", x: 1 }, /Unknown field/], ["archive", { id: 5 }, /id must be the id/], ["archive", { id: "ntf_000000000x", x: 1 }, /Unknown field/],
    ["preferences.list", { x: 1 }, /Unknown field/], ["preferences.set", { type: "listed", channel: "inbox", enabled: "no" }, /enabled must be/], ["preferences.set", { type: "listed", channel: "inbox", enabled: true, recipientId: "u" }, /Unknown field/],
    ["preferences.set", { type: "nope", channel: "inbox", enabled: true }, /Unknown notification type or channel/], ["preferences.set", { type: "listed", channel: "email", enabled: true }, /Unknown notification type or channel/],
    ["preferences.set", { type: "listed", channel: "constructor", enabled: true }, /Unknown notification type or channel/], ["preferences.set", { channel: "inbox", enabled: true }, /type must be/], ["preferences.set", { type: "listed", enabled: true }, /channel must be/],
    ["preferences.set", { type: "alarm", channel: "email", enabled: false }, /mandatory and cannot be switched off/],
  ])("refuses %s with %j", async (action, input, message) => {
    const h = harness()
    await expect(h.run(action, input)).rejects.toThrow(ValidationError)
    await expect(h.run(action, input)).rejects.toThrow(message)
  })

  it("holds an API key to its scopes", async () => {
    const h = harness()
    const context = h.request()
    const actor = { id: "user-1", kind: "service", authentication: { kind: "authenticated", method: API_KEY_AUTHENTICATION_METHOD, authenticatedAt: "2029-12-31T00:00:00.000Z", sessionId: "k1", restriction: { keyId: "k1", operations: ["xonava.notifications.list"], actions: [] } } }
    const key = { ...context, identity: { actor, subject: actor } } as unknown as RequestContext
    expect(await rowsOf(h, {}, key)).toEqual([])
    await expect(h.run("read", { id: "ntf_000000000x" }, key)).rejects.toThrow(CapabilityError)
  })

  it("does not lose a page to one unreadable or unknown payload", async () => {
    const h = await filled(1)
    const [record] = await h.store.list({ scopeId: T1, tenantId: "t1", recipientId: "user-1" }, { folder: "inbox", unreadOnly: false, limit: 1 }) as [NotificationRecord]
    await h.store.insert([{ ...record, id: "ntf_zzzzzzzzz1", dedupeKey: "bad", payloadVersion: 9 }, { ...record, id: "ntf_zzzzzzzzz2", dedupeKey: "gone", type: "gone", payloadVersion: 4 }])
    expect((await rowsOf(h)).map((row) => [row.type, row.version, row.payload])).toEqual([["gone", 4, null], ["listed", 9, null], ["listed", 1, { orderId: "o0" }]])
  })

  it("reports a live failure and still answers", async () => {
    const h = await filled(1, { live: { publish: async () => { throw new TypeError("down") } } })
    const { id } = (await rowsOf(h))[0]!
    expect(await h.run("read", { id })).toEqual({ id })
    expect(h.telemetry).toMatchObject([{ name: "notification.live.failed", severity: "warn", attributes: { errorClass: "TypeError" } }])
  })

  it("does not wait forever for a silent bus", async () => {
    const h = await filled(1)
    const silent = harness({ store: h.store, live: { publish: () => new Promise<void>(() => undefined) } })
    const { id } = (await rowsOf(h))[0]!
    vi.useFakeTimers()
    try {
      const done = silent.run("read", { id })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await done).toEqual({ id })
    } finally { vi.useRealTimers() }
    expect(silent.telemetry).toMatchObject([{ attributes: { errorClass: "TimeoutError" } }])
  })
})

describe("notify from a caller without an operation", () => {
  const caller = (signal?: AbortSignal) => createCallerContext({ scope: { kind: "tenant", tenantId: "t1" }, principal: { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: new Date(T0).toISOString() } }, ...(signal === undefined ? {} : { signal }) })
  const input: NotifyInput = { type: "listed", recipients: ["user-1", "user-2"], payload: { orderId: "o1" }, dedupeKey: "o1" }

  it("writes at once for each recipient, once per key, in the tenant of the caller, and signals", async () => {
    const h = harness()
    await h.service.notify(caller(), input)
    await h.service.notify(caller(), input)
    expect(await rowsOf(h)).toMatchObject([{ type: "listed", payload: { orderId: "o1" }, createdAt: new Date(T0).toISOString() }])
    expect(await rowsOf(h, {}, h.request("t1", "user-2"))).toHaveLength(1)
    expect(await rowsOf(h, {}, h.request("t2"))).toEqual([])
    expect(h.signals).toHaveLength(1)
    expect(h.signals[0]).toMatchObject({ scopeId: T1, messages: [{ kind: "notification" }, { kind: "notification" }] })
  })

  it("keeps the notification and reports it when the live signal fails", async () => {
    const h = harness({ live: { publish: async () => { throw new Error("bus down") } } })
    await h.service.notify(caller(), input)
    expect(await rowsOf(h)).toHaveLength(1)
    expect(h.telemetry.map(({ name }) => name)).toEqual(["notification.live.failed"])
  })

  it("refuses a type that also uses another channel, before anything is written", async () => {
    const h = harness()
    await expect(h.service.notify(caller(), { ...input, type: "order.shipped" })).rejects.toThrow("Notification order.shipped uses channel email, which is sent through the outbox of an operation. Fix: call notify inside an operation, or define a type with only the inbox.")
    await expect(h.service.notify(caller(), { ...input, type: "order.shipped", recipients: [] })).rejects.toThrow(ConfigurationError)
    expect(await rowsOf(h)).toEqual([])
  })

  it("needs the key's scope for it, and stops for an aborted caller", async () => {
    const h = harness()
    const restricted = (operations: string[]) => {
      const context = h.request()
      const actor = { id: "svc-1", kind: "service", authentication: { kind: "authenticated", method: API_KEY_AUTHENTICATION_METHOD, authenticatedAt: "2029-12-31T00:00:00.000Z", sessionId: "k1", restriction: { keyId: "k1", operations, actions: [] } } }
      return { ...context, identity: { actor, subject: actor } } as unknown as RequestContext
    }
    await expect(h.service.notify(restricted(["other"]), input)).rejects.toThrow(CapabilityError)
    expect(await rowsOf(h)).toEqual([])
    await h.service.notify(restricted([NOTIFY_OPERATION_KEY]), input)
    expect(await rowsOf(h)).toHaveLength(1)
    await expect(h.service.notify(caller(AbortSignal.abort()), { ...input, dedupeKey: "o2" })).rejects.toThrow()
    expect(await rowsOf(h)).toHaveLength(1)
  })
})

describe("preferences", () => {
  it("lists every type and channel with the default, and keeps a choice per person and tenant", async () => {
    const h = harness()
    const find = async (type: string, channel: string, context?: RequestContext) => (await h.run("preferences.list", {}, context)).rows.find((row) => row.type === type && row.channel === channel)
    expect((await h.run("preferences.list")).rows).toHaveLength(8)
    expect(await find("order.shipped", "sms")).toEqual({ type: "order.shipped", channel: "sms", enabled: false, mandatory: false })
    expect(await h.run("preferences.set", { type: "order.shipped", channel: "sms", enabled: true })).toEqual({ type: "order.shipped", channel: "sms", enabled: true, mandatory: false })
    expect(await find("order.shipped", "sms")).toMatchObject({ enabled: true })
    expect(await find("order.shipped", "sms", h.request("t1", "user-2"))).toMatchObject({ enabled: false })
    expect(await find("order.shipped", "sms", h.request("t2"))).toMatchObject({ enabled: false })
    expect(await h.run("preferences.set", { type: "alarm", channel: "email", enabled: true })).toEqual({ type: "alarm", channel: "email", enabled: true, mandatory: true })
    expect(await h.store.preferences({ scopeId: T1, tenantId: "t1", recipientId: "user-1" })).toHaveLength(1)
  })
})

describe("channel delivery", () => {
  const ready = async (options: Parameters<typeof harness>[0] = {}, input: Record<string, unknown> = {}) => {
    const h = harness(options)
    await h.notify(input)
    return { ...h, id: (h.outbox[0]!.payload as { id: string }).id }
  }

  it("sends the notification with a key that repeats", async () => {
    const h = await ready({}, { subject: { type: "order", id: "o1" } })
    await h.service.publisher.publish(h.event(h.id))
    await h.service.publisher.publish(h.event(h.id))
    expect(h.sent).toHaveLength(2)
    expect(h.sent[0]).toEqual({ recipientId: "user-1", scopeId: T1, idempotencyKey: `${h.id}:email`, notification: expect.objectContaining({ id: h.id, type: "order.shipped", payload: { orderId: "o1" }, subject: { type: "order", id: "o1" } }) })
    expect(h.sent[1]!.idempotencyKey).toBe(h.sent[0]!.idempotencyKey)
  })

  it("hands the signal and the deadline on", async () => {
    const h = await ready()
    const controller = new AbortController()
    const deadline = { expiresAt: new Date(T0 + 1000) } as never
    await h.service.publisher.publish(h.event(h.id), controller.signal, { deadline })
    const io = (h.port.send.mock.calls[0] as unknown[])[1] as { signal: AbortSignal; deadline: { expiresAt: Date } }
    expect(io.deadline.expiresAt).toEqual(new Date(T0 + 1000))
    controller.abort()
    expect(io.signal.aborted).toBe(true)
  })

  it("reads the preference when it sends", async () => {
    const h = await ready()
    await h.service.publisher.publish(h.event(h.id, "sms"))
    expect(h.sent).toEqual([])
    await h.run("preferences.set", { type: "order.shipped", channel: "sms", enabled: true })
    await h.service.publisher.publish(h.event(h.id, "sms"))
    expect(h.sent).toHaveLength(1)
    await h.run("preferences.set", { type: "order.shipped", channel: "email", enabled: false })
    await h.service.publisher.publish(h.event(h.id))
    expect(h.sent).toHaveLength(1)
  })

  it("sends a mandatory type whatever is stored", async () => {
    const h = await ready({}, { type: "alarm" })
    await h.store.setPreference({ scopeId: T1, tenantId: "t1", recipientId: "user-1" }, { type: "alarm", channel: "email", enabled: false }, "2030-01-01T00:00:00.000Z")
    await h.service.publisher.publish(h.event(h.id))
    expect(h.sent).toHaveLength(1)
  })

  it("does not send what was archived, erased, never stored, or belongs to another scope", async () => {
    const h = await ready()
    await h.service.publisher.publish(h.event(h.id, "email", "t2"))
    await h.service.publisher.publish(h.event("ntf_000000000x"))
    await h.run("archive", { id: h.id })
    await h.service.publisher.publish(h.event(h.id))
    expect(h.sent).toEqual([])
    const erased = await ready()
    await erased.store.prune("2099-01-01T00:00:00.000Z", 10)
    await erased.service.publisher.publish(erased.event(erased.id))
    expect(erased.sent).toEqual([])
  })

  it("sends what was read, and what is not in the inbox", async () => {
    const h = await ready()
    await h.run("read", { id: h.id })
    await h.service.publisher.publish(h.event(h.id))
    expect(h.sent[0]!.notification.read).toBe(true)
    const outside = await ready({}, { type: "digest" })
    await outside.service.publisher.publish(outside.event(outside.id))
    expect(outside.sent[0]!.notification).toMatchObject({ archived: false })
  })

  it("ignores other events, and drops a channel the definition no longer has", async () => {
    const h = await ready()
    await h.service.publisher.publish(h.event(h.id, "email", "t1", { eventType: "order.created" }))
    await h.service.publisher.publish(h.event(h.id, "push"))
    await h.service.publisher.publish(h.event(h.id, "inbox"))
    expect(h.sent).toEqual([])
  })

  it.each([["no id", { payload: { channel: "email" } }], ["no channel", { payload: { id: "ntf_000000000x" } }], ["an unknown version", { payloadVersion: 2 }]])("refuses an event with %s for good", async (_name, patch) => {
    const h = await ready()
    await expect(h.service.publisher.publish(h.event(h.id, "email", "t1", patch))).rejects.toThrow(/malformed/)
  })

  it("lets the relay retry a failed send, and never sends an unreadable payload", async () => {
    const h = await ready({ channels: { email: { send: async () => { throw new Error("provider down") } }, sms: { send: async () => undefined } } })
    await expect(h.service.publisher.publish(h.event(h.id))).rejects.toThrow("provider down")
    const other = await ready()
    const record = (await other.store.get(T1, other.id))!
    await other.store.insert([{ ...record, id: "ntf_zzzzzzzzz1", dedupeKey: "bad", payloadVersion: 9 }, { ...record, id: "ntf_zzzzzzzzz2", dedupeKey: "gone", type: "gone" }])
    await expect(other.service.publisher.publish(other.event("ntf_zzzzzzzzz1"))).rejects.toThrow()
    await expect(other.service.publisher.publish(other.event("ntf_zzzzzzzzz2"))).rejects.toThrow(/gone is not defined, so it cannot be sent/)
    expect(other.sent).toEqual([])
  })
})

describe("retention", () => {
  it("deletes what expired, within the limit", async () => {
    const h = harness()
    await h.notify({ type: "digest" })
    await h.notify({ type: "listed" })
    const prune = h.service.retentionPrune({ limit: 5 })
    expect(prune).toMatchObject({ name: "notifications", limit: 5 })
    expect(await prune.run(5)).toEqual({ deleted: 0 })
    h.wait(2 * 86_400_000 + 1)
    expect(await prune.run(5)).toEqual({ deleted: 1 })
    expect(await rowsOf(h)).toHaveLength(1)
    expect(h.service.retentionPrune().limit).toBe(500)
  })
  it.each([0, 10_001, 1.5])("refuses a limit of %s", (limit) => {
    expect(() => harness().service.retentionPrune({ limit })).toThrow(/limit of 1 to 10000/)
  })
  it("accepts the limits themselves", () => {
    for (const limit of [1, 10_000]) expect(harness().service.retentionPrune({ limit }).limit).toBe(limit)
  })
})

describe("the live topic of notifications", () => {
  const contextOf = (kind: string, id: string) => ({ identity: { actor: { kind: "human", id: "admin" }, subject: { kind, id } } }) as never
  const io = { signal: new AbortController().signal }

  it.each([["human", "user-1", true], ["human", "user-2", false], ["human", "admin", false], ["anonymous", "user-1", false]] as const)("admits %s %s: %s", (kind, id, admitted) => {
    expect(notificationLiveTopic.authorize(contextOf(kind, id), { recipient: "user-1" }, io)).toBe(admitted)
  })
})
