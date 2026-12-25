import type { DurableAuthorityProvenanceV1 } from "../domain/authority"
import type { ExecutionScope, ExecutionScopeId } from "../domain/executionScope"
import { assertDurableAuthorityProvenance } from "../domain/authority"
import { encodeExecutionScopeId, validateExecutionScope } from "../domain/executionScope"
import { ConfigurationError } from "../domain/errors"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { parseTraceContext, type TraceContext } from "../telemetry/tracing"

export interface EventProducerIdentity {
  readonly service: string
  readonly instance?: string
}

export interface EventEnvelope<TPayload = Record<string, unknown>> {
  readonly format: "framework.event"
  readonly formatVersion: 1
  readonly messageId: string
  readonly eventType: string
  readonly payloadVersion: number
  readonly occurredAt: string
  readonly scope: ExecutionScope
  readonly scopeId: ExecutionScopeId
  readonly correlationId: string
  readonly causationId?: string
  readonly producer: EventProducerIdentity
  readonly provenance: DurableAuthorityProvenanceV1
  /** W3C trace context of the producing span. Observational and optional: consumers start their span as its child, and a malformed value is ignored. */
  readonly traceContext?: TraceContext
  /** The outbox seal of a sealed message (0.12). Stored with the delivery, verified and removed before publishing. */
  readonly seal?: { readonly mac: string; readonly kid: string }
  readonly payload: TPayload
}

const required = (value: string, field: string): void => {
  if (value.trim().length === 0) throw new ConfigurationError(`${field} must be non-empty`)
}

function assertCanonicalTimestamp(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new ConfigurationError(`${field} must be an RFC 3339 UTC millisecond timestamp`)
  }
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new ConfigurationError(`${field} must be a valid RFC 3339 UTC millisecond timestamp`)
  }
}

export function createEventEnvelope<TPayload>(input: Omit<EventEnvelope<TPayload>, "format" | "formatVersion" | "scopeId">): EventEnvelope<TPayload> {
  required(input.messageId, "messageId")
  required(input.eventType, "eventType")
  required(input.correlationId, "correlationId")
  required(input.producer.service, "producer.service")
  if (!Number.isSafeInteger(input.payloadVersion) || input.payloadVersion < 1) throw new ConfigurationError("payloadVersion must be a positive integer")
  assertCanonicalTimestamp(input.occurredAt, "occurredAt")
  const scope = validateExecutionScope(input.scope)
  const scopeId = encodeExecutionScopeId(scope)
  assertDurableAuthorityProvenance(input.provenance)
  const provenanceScopeId = input.provenance.target?.scopeId
  if (!input.provenance.target || provenanceScopeId !== scopeId || encodeExecutionScopeId(input.provenance.target.scope) !== scopeId) {
    throw new ConfigurationError("Event envelope refused: its provenance target scope differs from the envelope scope, so it could cross scopes. Fix: build the provenance and the envelope from the same request context.")
  }
  if (input.provenance.correlationId !== input.correlationId) {
    throw new ConfigurationError("Event envelope refused: its provenance correlationId differs from the envelope correlationId. Fix: build the provenance and the envelope from the same request context.")
  }
  if (input.provenance.causationId !== input.causationId) {
    throw new ConfigurationError("Event envelope refused: its provenance causationId differs from the envelope causationId. Fix: build the provenance and the envelope from the same request context.")
  }
  // Never throws on a bad trace context: it is dropped, so tracing can never fail an event.
  const traceContext = parseTraceContext(input.traceContext)
  const { traceContext: _ignored, ...rest } = input
  void _ignored
  return Object.freeze({
    ...cloneAndFreezeDefinition({ ...rest, payload: input.payload, provenance: input.provenance }, true),
    ...(traceContext !== undefined ? { traceContext } : {}),
    format: "framework.event", formatVersion: 1, scope: Object.freeze({ ...scope }), scopeId,
    producer: Object.freeze({ ...input.producer }),
  })
}
