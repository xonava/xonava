import { assertOutboxScope, type OutboxRecord } from "@xonava/core/events"
import { canonicalJsonString } from "@xonava/core/serialization"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"

/** v3: canonical JSON in RFC 8785 key order. */
export const OUTBOX_FINGERPRINT_VERSION = "v3"
export const OUTBOX_FINGERPRINT_MISSING_ERROR = "Stored outbox fingerprint is missing; migrate fingerprints before replaying events."

export function assertOutboxProtectedFields(
  mapped: Record<string, unknown>,
  protectedFields: Record<string, unknown>,
): void {
  for (const [field, expected] of Object.entries(protectedFields)) {
    const mappedValue = mapped[field]
    if (mappedValue !== undefined && mappedValue !== expected) {
      throw new ConfigurationError(`Outbox mapper cannot override the framework-owned ${field}, because the framework sets it from the record it persists. Fix: remove ${field} from the mapper output, or map it to the value the framework supplies.`)
    }
  }
}

type FingerprintedOutboxFields = Pick<OutboxRecord, "type" | "version" | "scope" | "scopeId" | "aggregateType" | "aggregateId" | "payload">

function outboxFingerprintMaterial(record: FingerprintedOutboxFields): Record<string, unknown> {
  assertOutboxScope(record)
  return {
    type: record.type,
    version: record.version,
    scopeId: record.scopeId,
    aggregateType: record.aggregateType,
    aggregateId: record.aggregateId,
    payload: record.payload,
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export async function fingerprintOutboxRecord(record: FingerprintedOutboxFields): Promise<string> {
  return `${OUTBOX_FINGERPRINT_VERSION}:${await sha256Hex(canonicalJsonString(outboxFingerprintMaterial(record)))}`
}

/** Throws unless the stored fingerprint is exactly the current-version fingerprint of `record`. */
export async function assertOutboxFingerprintMatches(stored: unknown, expected: string, record: FingerprintedOutboxFields): Promise<void> {
  if (typeof stored !== "string" || stored.length === 0) throw new Error(OUTBOX_FINGERPRINT_MISSING_ERROR)
  if (stored === expected) return
  throw new ConflictError("Outbox idempotency key was reused for a different event")
}

/**
 * Framework-owned provenance column: when the outbox table declares a
 * `provenance` column, the record's authority provenance is always written
 * (mappers cannot replace it), so the envelope can be rebuilt for publishing.
 * A record that is not explicitly `kind: "internal"` must carry provenance and
 * only internal records store a null provenance (defence in depth behind the
 * construction-time check in `@xonava/core/events`).
 */
export function outboxProvenanceColumn(columns: object, record: { kind?: string; provenance?: unknown }): Record<string, unknown> {
  const internal = record.kind === "internal"
  const hasProvenance = record.provenance !== undefined && record.provenance !== null
  if (internal && hasProvenance) throw new ConfigurationError("An internal outbox record must not carry authority provenance")
  if (!internal && !hasProvenance) throw new ConfigurationError("A durable outbox record requires authority provenance; mark framework-internal records with kind \"internal\"")
  const column = (columns as Record<string, { dataType?: unknown } | undefined>).provenance
  if (!column) return {}
  if (!hasProvenance) return { provenance: null }
  return { provenance: column.dataType === "json" ? record.provenance : JSON.stringify(record.provenance) }
}
