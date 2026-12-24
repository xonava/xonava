import { describe, expect, it } from "vitest"
import type { FencingToken } from "../../../domain/fencing"
import { acknowledgeInboxRecord, claimInboxRecord, claimOutboxDelivery, markOutboxDeliveryPublished, observeInboxRecord, recordOutboxDeliveryFailure, deadLetterInboxRecord, scheduleInboxRetry } from "../delivery"
import { consumeInboxMessage, deliverOutboxMessage } from "../deliveryRunner"
import type { InboxKey, InboxPort, InboxRecord } from "../inbox"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxStore } from "../outboxStore"
import { defineConsumer } from "../../consumerDefinition"
import { createEventEnvelope, type EventEnvelope } from "../../eventEnvelope"
import { ValidationError } from "../../../domain/errors"
import { encodeExecutionScopeId } from "../../../domain/executionScope"
import { SPAN_ATTRIBUTES, SPAN_NAMES, type TracingPort } from "../../../telemetry/tracing"
import { createRecordingTracing } from "../../../telemetry/__tests__/recordingTracing"

const t0 = new Date("2026-10-01T00:00:00.000Z")
const scope = { kind: "tenant", tenantId: "tenant-SECRET" } as const
const scopeId = encodeExecutionScopeId(scope)
const principal = { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } }
const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor: principal, subject: principal, source: { kind: "route", routeKey: "invoice.create" }, target: { scope, scopeId }, grantId: "g1", purpose: "create", reason: "request", delegationChain: [], policy: { policyKey: "p1", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-01-01T00:00:00.000Z", correlationId: "corr-1" } as never
const PRODUCER = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"

function envelopeWith(traceContext?: unknown): EventEnvelope {
  return createEventEnvelope({ messageId: "m-SECRET", eventType: "order.placed", payloadVersion: 1, occurredAt: t0.toISOString(), scope, correlationId: "corr-1", producer: { service: "orders" }, provenance, payload: { id: "o-SECRET" }, ...(traceContext !== undefined ? { traceContext: traceContext as never } : {}) } as never)
}

function outbox(envelope: EventEnvelope): OutboxStore {
  const rows = new Map<string, OutboxDeliveryRecord>([[envelope.messageId, { envelope, scopeId, idempotencyKey: "k1", state: "pending", attempt: 0, claim: null }]])
  return {
    append: async (record) => record,
    get: async (key) => rows.get(key.messageId) ?? null,
    claim: async (key, owner, leaseMs) => { const next = claimOutboxDelivery(rows.get(key.messageId)!, { owner, token: "t1", leaseMs, now: t0 }); if (next) rows.set(key.messageId, next); return next },
    markPublished: async (key: OutboxDeliveryKey, fence: FencingToken) => markOutboxDeliveryPublished(rows.get(key.messageId)!, fence, t0),
    recordFailure: async (key, fence, code, delayMs, maxAttempts) => recordOutboxDeliveryFailure(rows.get(key.messageId)!, { fence, code, delayMs, maxAttempts, now: t0 }),
  }
}

function inboxPort(): InboxPort {
  const rows = new Map<string, InboxRecord>()
  const id = (key: InboxKey): string => `${key.consumerKey}:${key.messageId}`
  return {
    observe: async (record) => { const next = observeInboxRecord(rows.get(id(record)) ?? null, record, t0); rows.set(id(record), next); return next },
    get: async (key) => rows.get(id(key)) ?? null,
    claim: async (key, owner, leaseMs) => { const next = claimInboxRecord(rows.get(id(key))!, { owner, token: "c1", leaseMs, now: t0 })!; rows.set(id(key), next); return next },
    renew: async () => { throw new Error("unused") },
    acknowledge: async <T>(key: InboxKey, fence: FencingToken, mutation: (transaction?: unknown) => Promise<T>) => { const next = acknowledgeInboxRecord(rows.get(id(key))!, fence, t0); const result = await mutation("tx"); rows.set(id(key), next); return { record: next, result } },
    scheduleRetry: async (key, fence, code, delayMs, maxAttempts) => scheduleInboxRetry(rows.get(id(key))!, { fence, code, delayMs, maxAttempts, now: t0 }),
    deadLetter: async (key, fence, code) => deadLetterInboxRecord(rows.get(id(key))!, { fence, code, now: t0 }),
    replay: async () => { throw new Error("unused") },
  }
}

const consumer = defineConsumer({ key: "ledger", definitionVersion: 1, eventType: "order.placed", acceptedPayloadVersions: [1], authority: "event-provenance", retry: { maxAttempts: 3, delayMs: () => 100 }, transaction: { mode: "required" } })

describe("event envelope trace context", () => {
  it("keeps a valid trace context and drops a malformed one without throwing", () => {
    expect(envelopeWith({ traceparent: PRODUCER, tracestate: "v=1" }).traceContext).toEqual({ traceparent: PRODUCER, tracestate: "v=1" })
    for (const bad of [{ traceparent: "garbage" }, { traceparent: 12 }, "string", null, {}]) expect("traceContext" in envelopeWith(bad)).toBe(false)
    expect("traceContext" in envelopeWith()).toBe(false)
  })
})

describe("outbox delivery spans", () => {
  it("starts the deliver span as a child of the producer's context, and publish under it", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const result = await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing })
    expect(result.outcome).toBe("published")
    const [deliver, publish] = tracing.spans
    expect(deliver).toMatchObject({ name: SPAN_NAMES.outboxDeliver, kind: "consumer", traceId: "0af7651916cd43dd8448eb211c80319c", parentSpanId: "b7ad6b7169203331", status: "ok", attributes: { [SPAN_ATTRIBUTES.outboxEventType]: "order.placed", [SPAN_ATTRIBUTES.outcome]: "ok" } })
    expect(publish).toMatchObject({ name: SPAN_NAMES.outboxPublish, kind: "producer", traceId: deliver!.traceId, parentSpanId: deliver!.spanId, status: "ok" })
    const serialized = JSON.stringify(tracing.spans)
    for (const secret of ["m-SECRET", "o-SECRET", "tenant-SECRET"]) expect(serialized).not.toContain(secret)
  })

  it("starts a new trace when the envelope carries no context", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith()
    await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing })
    expect(tracing.byName(SPAN_NAMES.outboxDeliver)[0]!.parentSpanId).toBeUndefined()
  })

  it("ignores a malformed context stored on a hand-built envelope", async () => {
    const tracing = createRecordingTracing()
    const envelope = { ...envelopeWith(), traceContext: { traceparent: "00-bad" } } as unknown as EventEnvelope
    await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing })
    expect(tracing.byName(SPAN_NAMES.outboxDeliver)[0]!.parentSpanId).toBeUndefined()
  })

  it("records a failed publish on the publish span with the framework code, and the delivery outcome on the deliver span", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const result = await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => { throw new ValidationError("broker said tenant-SECRET") } }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing, random: () => 0 })
    expect(result.outcome).toBe("dead_lettered")
    expect(tracing.byName(SPAN_NAMES.outboxPublish)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "VALIDATION_ERROR", [SPAN_ATTRIBUTES.errorClass]: "ValidationError" } })
    expect(tracing.byName(SPAN_NAMES.outboxDeliver)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "DELIVERY_DEAD_LETTERED" } })
    expect(JSON.stringify(tracing.spans)).not.toContain("tenant-SECRET")
  })

  it("ends the deliver span as an error when the store transition throws", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const store = { ...outbox(envelope), markPublished: async () => { throw new TypeError("db down") } }
    await expect(deliverOutboxMessage({ store, publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing })).rejects.toThrow("db down")
    expect(tracing.byName(SPAN_NAMES.outboxDeliver)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorClass]: "TypeError" } })
  })

  it("starts no span for a message that cannot be claimed", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith()
    const store = { ...outbox(envelope), claim: async () => null }
    await expect(deliverOutboxMessage({ store, publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing })).resolves.toMatchObject({ outcome: "not_claimable" })
    expect(tracing.spans).toEqual([])
  })

  it("delivers identically when the tracer throws", async () => {
    const throwing: TracingPort = { startSpan: () => { throw new Error("down") }, inject: () => { throw new Error("down") }, extract: () => { throw new Error("down") } }
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const result = await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => undefined }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, tracing: throwing })
    expect(result.outcome).toBe("published")
  })
})

describe("inbox consume spans", () => {
  it("starts the consumer span in the producer's trace", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const result = await consumeInboxMessage({ inbox: inboxPort(), envelope, consumer, owner: "w", leaseMs: 1000, handle: async () => "done", now: () => t0, tracing })
    expect(result.outcome).toBe("processed")
    expect(tracing.spans).toHaveLength(1)
    expect(tracing.spans[0]).toMatchObject({ name: SPAN_NAMES.inboxConsume, kind: "consumer", traceId: "0af7651916cd43dd8448eb211c80319c", parentSpanId: "b7ad6b7169203331", status: "ok", attributes: { [SPAN_ATTRIBUTES.outboxEventType]: "order.placed" } })
  })

  it("marks a retried handler failure as an error with the delivery outcome code only", async () => {
    const tracing = createRecordingTracing()
    const envelope = envelopeWith({ traceparent: PRODUCER })
    const result = await consumeInboxMessage({ inbox: inboxPort(), envelope, consumer, owner: "w", leaseMs: 1000, handle: async () => { throw new Error("handler said o-SECRET") }, now: () => t0, tracing })
    expect(result.outcome).toBe("retry_scheduled")
    expect(tracing.spans[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "DELIVERY_RETRY_SCHEDULED" } })
    expect(JSON.stringify(tracing.spans)).not.toContain("o-SECRET")
  })

  it("ends the span as an error when the envelope does not match the consumer", async () => {
    const tracing = createRecordingTracing()
    const other = defineConsumer({ key: "other", definitionVersion: 1, eventType: "order.cancelled", acceptedPayloadVersions: [1], authority: "event-provenance", retry: { maxAttempts: 3, delayMs: () => 100 }, transaction: { mode: "required" } })
    await expect(consumeInboxMessage({ inbox: inboxPort(), envelope: envelopeWith(), consumer: other, owner: "w", leaseMs: 1000, handle: async () => 1, tracing })).rejects.toThrow()
    expect(tracing.spans[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "CONFIGURATION_ERROR" } })
  })

  it("is unaffected by a tracer that throws", async () => {
    const throwing: TracingPort = { startSpan: () => { throw new Error("down") }, inject: () => { throw new Error("down") }, extract: () => { throw new Error("down") } }
    const result = await consumeInboxMessage({ inbox: inboxPort(), envelope: envelopeWith({ traceparent: PRODUCER }), consumer, owner: "w", leaseMs: 1000, handle: async () => "done", now: () => t0, tracing: throwing })
    expect(result).toMatchObject({ outcome: "processed", result: "done" })
  })
})

describe("outbox delivery metrics", () => {
  it("records attempts and lag by event type and outcome, and no id", async () => {
    const records: [string, number, Record<string, string>][] = []
    const metrics = { record: (metric: { name: string }, value: number, labels: Record<string, string>) => { records.push([metric.name, value, { ...labels }]) } }
    const envelope = envelopeWith()
    await deliverOutboxMessage({ store: outbox(envelope), publisher: { publish: async () => { throw new Error("down") } }, key: { messageId: envelope.messageId, scopeId }, owner: "r", leaseMs: 1000, metrics })
    expect(records.map(([name]) => name)).toEqual(["xonava.outbox.delivery.attempts", "xonava.outbox.delivery.lag"])
    expect(records[0]).toEqual(["xonava.outbox.delivery.attempts", 1, { "xonava.event.type": "order.placed", "xonava.outcome": "retry_scheduled" }])
    expect(records[1]![1]).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(records)).not.toContain("SECRET")
  })
})
