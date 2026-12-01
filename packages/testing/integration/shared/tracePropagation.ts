import { expect } from "vitest"
import { InMemorySpanExporter, BasicTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { createOpenTelemetryTracing } from "@xonava/adapters/opentelemetry"
import { encodeExecutionScopeId, type DurableAuthorityProvenanceV1 } from "@xonava/core/domain"
import { createDurableOutboxRecord, createEnvelopeFromOutboxRecord, createOutboxRecordFromEnvelope, deliverOutboxMessage, type OutboxRecord, type OutboxSinkFactory, type OutboxStore } from "@xonava/core/events"
import { createOperationContext, runOperation, type OperationDefinition } from "@xonava/core/operation"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { allowUnrestricted } from "./allowUnrestricted.js"

export const traceScope = { kind: "platform", platformKey: "otel" } as const
const actor = { id: "otel-user", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const scopeId = encodeExecutionScopeId(traceScope)
const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor, source: { kind: "route", routeKey: "otel" }, target: { scope: traceScope, scopeId }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-09-10T00:00:00.000Z", correlationId: "otel-correlation" } as unknown as DurableAuthorityProvenanceV1

/** Maps the framework outbox record onto a table with a `trace_context` column: the supported way for a deployment to persist it. */
export const mapTraceOutboxRecord = (record: OutboxRecord): Record<string, unknown> => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt, traceContext: record.traceContext === undefined ? null : JSON.stringify(record.traceContext) })

export interface TracePropagationHarness {
  readonly persistence: PersistenceProvider
  readonly outboxSinkFactory: OutboxSinkFactory
  /** "transaction": a standard mutation. "atomic-batch": D1, whose outbox record is read from the committed batch plan. */
  readonly shape: "transaction" | "atomic-batch"
  /** The `trace_context` column of the outbox row written for `aggregateId`, as stored. */
  readStoredTraceContext(aggregateId: string): Promise<unknown>
  /** The batch plan's outbox records (atomic-batch shape only). */
  readonly batchRecords?: OutboxRecord[]
  /** The dialect's delivery store. */
  readonly deliveryStore: OutboxStore
}

/**
 * A traced operation appends a durable outbox record; the record carries the producer's W3C context into the dialect's outbox
 * row; the delivery runner delivers the envelope rebuilt from it and its consumer span joins the producer's trace.
 */
export async function assertTraceContinuesThroughOutbox(harness: TracePropagationHarness, prefix: string): Promise<void> {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  const tracing = createOpenTelemetryTracing(provider.getTracer("integration"))
  const aggregateId = `${prefix}-order`
  const tenantLike = `${prefix}-request-SECRET`
  const allow = allowUnrestricted("id")
  const record = () => createDurableOutboxRecord({ type: "order.placed", version: 1, scope: traceScope, scopeId, aggregateType: "order", aggregateId, payload: { id: aggregateId }, idempotencyKey: `${prefix}-key`, producer: { service: "otel-test" }, correlationId: "otel-correlation", provenance })
  const definition = (harness.shape === "transaction"
    ? { key: "otel.place", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: { addDurableEffect: (entry: { name: string; outbox: unknown }) => void } }) => { operation.addDurableEffect({ name: "placed", outbox: record() }); return aggregateId } }
    : { key: "otel.place", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, authorization: { authorize: async () => ({ allowed: true }) }, prepare: ({ operation }: { operation: { addOutboxRecord: (record: unknown) => void } }) => { operation.addOutboxRecord(record()); return { commands: [], result: aggregateId } } }) as unknown as OperationDefinition<Record<string, never>, string>
  const environment = {
    ...createOperationContext({ persistence: harness.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, outboxSinkFactory: harness.outboxSinkFactory, tracing, ...(harness.shape === "transaction" ? {} : { requireMutationPlan: false }) }),
    request: { requestId: tenantLike, correlationId: "otel-correlation", identity: { actor, subject: actor }, scope: traceScope, scopeId } as never,
  }
  await expect(runOperation({ operation: environment, definition, input: {} })).resolves.toBe(aggregateId)

  // What the dialect stored (pg/mysql: the real outbox row; d1: the committed batch plan).
  let stored: unknown
  if (harness.shape === "transaction") {
    const raw = await harness.readStoredTraceContext(aggregateId)
    stored = typeof raw === "string" ? JSON.parse(raw) : raw
  } else stored = harness.batchRecords!.find((item) => item.aggregateId === aggregateId)?.traceContext
  const context = stored as { traceparent: string }
  expect(context.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)

  // The relay rebuilds the envelope from the stored row and hands it to the dialect's delivery store.
  const envelope = createEnvelopeFromOutboxRecord({ ...record(), id: `${prefix}-message`, occurredAt: new Date("2026-09-10T00:00:00.000Z"), traceContext: context as never } as OutboxRecord)
  await harness.deliveryStore.append({ envelope, scopeId, idempotencyKey: `${prefix}-key`, state: "pending", attempt: 0, claim: null })
  const stagedRecord = createOutboxRecordFromEnvelope(envelope, `${prefix}-key`, { type: "order", id: aggregateId })
  expect(stagedRecord.traceContext).toEqual(context)
  const delivered = await deliverOutboxMessage({ store: harness.deliveryStore, publisher: { publish: async (published) => { expect(published.traceContext).toEqual(context) } }, key: { messageId: envelope.messageId, scopeId }, owner: "otel-relay", leaseMs: 5_000, tracing })
  expect(delivered.outcome).toBe("published")

  const spans = exporter.getFinishedSpans()
  const byName = (name: string) => spans.filter((span) => span.name === name)
  const operationSpan = byName("xonava.operation")[0]!
  const deliverSpan = byName("xonava.outbox.deliver")[0]!
  const publishSpan = byName("xonava.outbox.publish")[0]!
  expect(operationSpan.spanContext().traceId).toBe(context.traceparent.split("-")[1])
  // The consumer span has the producer's trace id and is a child of the appending span.
  expect(deliverSpan.spanContext().traceId).toBe(operationSpan.spanContext().traceId)
  expect(deliverSpan.parentSpanContext?.spanId).toBe(context.traceparent.split("-")[2])
  expect(publishSpan.parentSpanContext?.spanId).toBe(deliverSpan.spanContext().spanId)
  if (harness.shape === "transaction") {
    const append = byName("xonava.outbox.append")[0]!
    expect(append.spanContext().spanId).toBe(context.traceparent.split("-")[2])
    expect(byName("xonava.transaction")).toHaveLength(1)
    expect(append.attributes).toMatchObject({ "xonava.outbox.event_type": "order.placed" })
  } else expect(operationSpan.spanContext().spanId).toBe(context.traceparent.split("-")[2])
  // No request data in any span.
  const serialized = JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status })))
  for (const secret of [aggregateId, tenantLike, `${prefix}-key`, `${prefix}-message`, "otel-user"]) expect(serialized).not.toContain(secret)
}
