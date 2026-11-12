import { getTableColumns, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { validateAuditPrune, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { d1EpochMillisecondsAfter, getAffectedRows } from "./d1Utils"

/**
 * The cutoff in the column's own representation, by the database clock: ISO text for a text column, epoch milliseconds
 * for an integer column, and drizzle's own encoding for an integer timestamp column.
 */
function cutoffFor(column: AnyColumn, olderThanMs: number): SQL {
  const epochMs = d1EpochMillisecondsAfter(-olderThanMs)
  switch (column.columnType) {
    case "SQLiteText": return sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${epochMs} / 1000.0, 'unixepoch')`
    // A plain integer column is epoch milliseconds; a drizzle integer timestamp is milliseconds unless its mode is seconds.
    case "SQLiteInteger":
    case "SQLiteTimestamp": return (column as { mode?: string }).mode === "timestamp" ? sql`(${epochMs} / 1000)` : epochMs
    default: throw new ConfigurationError("D1 audit retention requires a text, integer or timestamp createdAt column")
  }
}

/**
 * Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a `createdAt` column holding
 * ISO-8601 UTC text (as `Date.prototype.toISOString` writes), epoch milliseconds, or a drizzle integer timestamp.
 */
export class DrizzleD1AuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn

  constructor(private readonly db: DrizzleSessionLike, private readonly table: AnySQLiteTable) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt) throw new ConfigurationError("D1 audit retention requires an id column and a createdAt column")
    cutoffFor(columns.createdAt, 1)
    this.id = columns.id
    this.createdAt = columns.createdAt
  }

  /** Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const { olderThanMs, limit } = validateAuditPrune(request)
    const expired = sql`${this.createdAt} < ${cutoffFor(this.createdAt, olderThanMs)}`
    const result = await this.db.delete(this.table).where(sql`${this.id} IN (SELECT ${this.id} FROM ${this.table} WHERE ${expired} LIMIT ${limit}) AND ${expired}`)
    return { deleted: getAffectedRows(result) }
  }
}

export function createDrizzleD1AuditRetention(db: DrizzleSessionLike, table: AnySQLiteTable): AuditRetentionPort {
  return new DrizzleD1AuditRetention(db, table)
}
