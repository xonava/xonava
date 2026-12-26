import { ConfigurationError } from "../../domain/errors"
import { parseTraceContext } from "../../telemetry/tracing"
import { createEventEnvelope, type EventEnvelope } from "../eventEnvelope"
import type { DurableOutboxRecord, OutboxRecord } from "./outbox"

export function createOutboxRecordFromEnvelope(envelope: EventEnvelope, idempotencyKey: string, aggregate: { type: string; id: string }): DurableOutboxRecord {
  return {
    id: envelope.messageId,
    type: envelope.eventType,
    version: envelope.payloadVersion,
    scope: envelope.scope,
    scopeId: envelope.scopeId,
    correlationId: envelope.correlationId,
    ...(envelope.causationId === undefined ? {} : { causationId: envelope.causationId }),
    producer: envelope.producer,
    ...(envelope.traceContext !== undefined ? { traceContext: envelope.traceContext } : {}),
    provenance: envelope.provenance,
    aggregateType: aggregate.type,
    aggregateId: aggregate.id,
    payload: envelope.payload,
    idempotencyKey,
    occurredAt: new Date(envelope.occurredAt),
  }
}

/**
 * Rebuilds the publishable envelope from a committed outbox record. Fails
 * closed when the record has no producer or provenance rather than inventing
 * authority for an event.
 */
export function createEnvelopeFromOutboxRecord(record: OutboxRecord): EventEnvelope {
  if (record.kind === "internal") throw new ConfigurationError("An internal outbox record cannot be published as an event envelope, because internal records carry no authority. Fix: stage a durable record with provenance for events that leave the service.")
  if (!record.provenance) throw new ConfigurationError("Outbox record has no authority provenance, so it cannot be published as an event envelope. Fix: stage it as a durable record built from the request context.")
  if (!record.producer) throw new ConfigurationError("Outbox record has no producer identity, so its source cannot be attributed. Fix: stage it with the producer identity from the request context.")
  const correlationId = record.correlationId ?? record.provenance.correlationId
  if (typeof correlationId !== "string" || !correlationId) throw new ConfigurationError("Outbox record has no correlation id, so it cannot be traced. Fix: stage it with the correlation id from the request context.")
  const traceContext = parseTraceContext(record.traceContext)
  return createEventEnvelope({
    messageId: record.id, eventType: record.type, payloadVersion: record.version, occurredAt: record.occurredAt.toISOString(),
    scope: record.scope, correlationId, ...(record.causationId !== undefined ? { causationId: record.causationId } : {}),
    producer: record.producer, provenance: record.provenance, payload: record.payload,
    ...(traceContext !== undefined ? { traceContext } : {}),
    ...(record.seal !== undefined ? { seal: record.seal } : {}),
  })
}
