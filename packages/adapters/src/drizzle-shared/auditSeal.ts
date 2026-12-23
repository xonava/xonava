import type { AuditRecord, AuditSealer } from "@xonava/core/events"
import { ConfigurationError } from "@xonava/core/domain"
import { getTableColumns, type Table } from "drizzle-orm"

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

/**
 * The reason column of one record. A record without a reason adds nothing. One with a reason needs a mapped column: Drizzle would
 * otherwise drop the value without a word.
 */
export function auditReasonColumns(table: unknown, record: AuditRecord): { reason?: string } {
  if (record.reason === undefined) return {}
  if ((getTableColumns(table as Table) as Record<string, unknown>).reason === undefined) throw new ConfigurationError("The audit table has no reason column, so this record's reason cannot be stored. Fix: apply the audit reason migration (0017 on PostgreSQL, 0019 on MySQL, 0018 on D1) and map a reason column on your audit table.")
  return { reason: record.reason }
}
