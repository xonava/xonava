import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { getTableColumns, sql, type AnyColumn } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { validateAuditPrune, type AssertionRetentionPort, type AuditPruneRequest, type AuditPruneResult } from "@xonava/core/events"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { d1ColumnCutoff, getAffectedRows } from "./d1Utils"

const UNSUPPORTED_CREATED_AT_MS = "D1 assertion retention requires an integer createdAtMs column (epoch milliseconds)"

/**
 * Creates the prune of a D1 guard table (`idempotency_assertions`, the table the atomic batches write their mutation-assertion and
 * idempotency-commit guards to). It needs a `createdAtMs` column (migration `0012`, epoch milliseconds). A NULL `createdAtMs` is a
 * guard written before `0012`, so it is pruned like any old row. The table has no primary key, so rows are addressed by `rowid`:
 * the table must be a rowid table, as every framework table is.
 *
 * Nothing reads a guard row after its batch commits (the ownership fence reads `idempotency_receipts`, and a batch checks its own
 * guard in the same statement group), so deleting one cannot change the outcome of a batch in flight.
 */
export function createDrizzleD1AssertionRetention(db: DrizzleSessionLike, table: AnySQLiteTable): AssertionRetentionPort {
  const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
  const createdAtMs = columns.createdAtMs
  if (!createdAtMs) throw new ConfigurationError("D1 assertion retention requires a createdAtMs column")
  // Fail closed: the guard writes epoch milliseconds, so any other column type would compare against the wrong representation.
  if (createdAtMs.columnType !== "SQLiteInteger") throw new ConfigurationError(UNSUPPORTED_CREATED_AT_MS)
  return explainMissingDomain({
    /** Deletes up to `limit` guard rows older than `olderThanMs` (or never stamped) by the database clock. */
    async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
      const { olderThanMs, limit } = validateAuditPrune(request)
      const cutoff = d1ColumnCutoff(createdAtMs, olderThanMs, UNSUPPORTED_CREATED_AT_MS)
      const expired = sql`(${createdAtMs} IS NULL OR ${createdAtMs} < ${cutoff})`
      const result = await db.delete(table).where(sql`rowid IN (SELECT rowid FROM ${table} WHERE ${expired} LIMIT ${limit})`)
      return { deleted: getAffectedRows(result) }
    },
  }, "d1")
}
