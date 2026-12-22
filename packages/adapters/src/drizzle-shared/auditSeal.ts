import type { AuditRecord, AuditSealer } from "@xonava/core/events"

/**
 * The extra columns of a sealed audit record, or none when no sealer is configured. All three dialects write the same values, so a record
 * sealed through any sink verifies the same way. A sealer that rejects fails the write, and with it the business transaction: a record that
 * could not be protected is never written as if it had been.
 */
export async function sealedAuditColumns(sealer: AuditSealer | undefined, record: AuditRecord): Promise<Record<string, unknown>> {
  if (sealer === undefined) return {}
  const sealed = await sealer.seal(record)
  return { seal: sealed.seal, sealKid: sealed.sealKid, fieldDigests: JSON.stringify(sealed.fieldDigests), chainScope: sealed.chainScope }
}
