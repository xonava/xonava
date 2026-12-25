import type { IoContext } from "../../operation/deadline"
import type { PersistenceProvider } from "../../persistence/provider"
import type { EventEnvelope } from "../eventEnvelope"
import { ConfigurationError } from "../../domain/errors"
import { assertDurableAuthorityProvenance, type DurableAuthorityProvenanceV1 } from "../../domain/authority"
import { encodeExecutionScopeId, type ExecutionScope, type ExecutionScopeId } from "../../domain/executionScope"
import { createEventEnvelope } from "../eventEnvelope"
import { parseTraceContext, type TraceContext } from "../../telemetry/tracing"

interface OutboxRecordFields {
  id?: string
  type: string
  version: number
  tenantId?: string | null
  scope: ExecutionScope
  scopeId: ExecutionScopeId
  aggregateType: string
  aggregateId: string
  payload: Record<string, unknown>
  idempotencyKey: string
  occurredAt?: Date
  correlationId?: string
  causationId?: string
  producer?: EventEnvelope["producer"]
  /**
   * W3C trace context of the span that appended this record (`traceparent`, optional `tracestate`). Set by the framework inside a
   * traced operation; observational only: it is not part of the idempotency fingerprint and a malformed value is ignored.
   */
  traceContext?: TraceContext
  /** The stored seal of a sealed row (0.12), carried into the envelope when a relay rebuilds the record. Sinks compute their own. */
  seal?: { readonly mac: string; readonly kid: string }
}

/**
 * An outbox record that may be published to external consumers as an event
 * envelope. The authority it was produced under is required at construction;
 * a missing or invalid provenance is a type error and a construction-time
 * `ConfigurationError`, never a late publication failure.
 */
export interface NewDurableOutboxRecord extends OutboxRecordFields {
  /** Optional discriminant; a record without `kind` is durable. */
  kind?: "durable"
  provenance: DurableAuthorityProvenanceV1
}

/**
 * An outbox record for framework-internal consumers only (for example the
 * transactional audit write). It carries no authority provenance and can never
 * be rebuilt into an event envelope or published externally.
 */
export interface NewInternalOutboxRecord extends OutboxRecordFields {
  kind: "internal"
  provenance?: never
}

/** A new outbox record that is explicitly classified as durable or internal. */
export type ClassifiedNewOutboxRecord = NewDurableOutboxRecord | NewInternalOutboxRecord

export type DurableOutboxRecord = NewDurableOutboxRecord & { id: string; occurredAt: Date }
export type InternalOutboxRecord = NewInternalOutboxRecord & { id: string; occurredAt: Date }
export type OutboxRecord = DurableOutboxRecord | InternalOutboxRecord

export function isInternalOutboxRecord(record: Pick<ClassifiedNewOutboxRecord, "kind">): record is Pick<NewInternalOutboxRecord, "kind"> {
  return record.kind === "internal"
}

/**
 * Classifies a record explicitly and validates it: an internal record must not
 * carry provenance; any other record must carry a valid
 * `DurableAuthorityProvenanceV1`. Throws `ConfigurationError` otherwise.
 */
export function assertOutboxRecordClassified(record: ClassifiedNewOutboxRecord): void {
  const kind: unknown = record.kind
  if (kind !== undefined && kind !== "durable" && kind !== "internal") throw new ConfigurationError("outbox record kind must be \"durable\" or \"internal\"")
  if (kind === "internal") {
    if (record.provenance !== undefined) throw new ConfigurationError("An internal outbox record must not carry authority provenance")
    return
  }
  const provenance: unknown = record.provenance
  if (typeof provenance !== "object" || provenance === null) {
    throw new ConfigurationError("A durable outbox record requires authority provenance; mark framework-internal records with kind \"internal\"")
  }
  assertDurableAuthorityProvenance(provenance as DurableAuthorityProvenanceV1)
}

/** Builds a durable outbox record, throwing `ConfigurationError` when provenance is missing or invalid. */
export function createDurableOutboxRecord(input: Omit<NewDurableOutboxRecord, "kind">): NewDurableOutboxRecord {
  const record: NewDurableOutboxRecord = { ...input, kind: "durable" }
  assertOutboxScope(record)
  assertOutboxRecordClassified(record)
  return record
}

/** Builds an internal-only outbox record; it can never be published as an event envelope. */
export function createInternalOutboxRecord(input: Omit<NewInternalOutboxRecord, "kind" | "provenance">): NewInternalOutboxRecord {
  const record: NewInternalOutboxRecord = { ...input, kind: "internal" }
  assertOutboxScope(record)
  assertOutboxRecordClassified(record)
  return record
}

export function assertOutboxScope(record: Pick<OutboxRecordFields, "scope" | "scopeId">): void {
  if (encodeExecutionScopeId(record.scope) !== record.scopeId) throw new ConfigurationError("Outbox record refused: its scope identity does not match its scope, so it may have been altered. Fix: build the record from the request context.")
}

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

export function normalizeOutboxRecord(record: NewDurableOutboxRecord, defaults: { id: string; occurredAt: Date }): DurableOutboxRecord
export function normalizeOutboxRecord(record: NewInternalOutboxRecord, defaults: { id: string; occurredAt: Date }): InternalOutboxRecord
export function normalizeOutboxRecord(record: ClassifiedNewOutboxRecord, defaults: { id: string; occurredAt: Date }): OutboxRecord
export function normalizeOutboxRecord(record: ClassifiedNewOutboxRecord, defaults: { id: string; occurredAt: Date }): OutboxRecord {
  assertOutboxScope(record)
  assertOutboxRecordClassified(record)
  return {
    ...record,
    id: record.id ?? defaults.id,
    occurredAt: record.occurredAt ?? defaults.occurredAt,
  }
}

export interface OutboxSink {
  append(record: OutboxRecord, io?: IoContext): Promise<void>
  /**
   * Optional batch form of `append`: stages every record in order, in as few statements as the store allows. It must agree
   * with calling `append` for each record in turn: the same idempotent replays and the same fingerprint-conflict refusal.
   * The operation pipeline uses it when the sink has it and loops over `append` otherwise.
   */
  appendMany?(records: readonly OutboxRecord[], io?: IoContext): Promise<void>
}

export interface OutboxSinkFactory {
  create(persistence: PersistenceProvider): OutboxSink
}
