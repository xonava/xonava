import { getTableColumns, sql, type AnyColumn } from "drizzle-orm"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import { validateAuditPrune, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { getAffectedRows } from "./pgUtils"

const TIMESTAMP_COLUMNS: ReadonlySet<string> = new Set(["PgTimestamp", "PgTimestampString"])

/** Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a timestamp `createdAt`. */
export class DrizzlePgAuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn

  constructor(private readonly db: DrizzleSessionLike, private readonly table: AnyPgTable) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt || !TIMESTAMP_COLUMNS.has(columns.createdAt.columnType)) {
      throw new ConfigurationError("PostgreSQL audit retention requires an id column and a timestamp createdAt column")
    }
    this.id = columns.id
    this.createdAt = columns.createdAt
  }

  /**
   * Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. ARRAY(...) runs the
   * SKIP LOCKED subquery once, so the limit bounds the delete and overlapping calls delete disjoint rows.
   */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const { olderThanMs, limit } = validateAuditPrune(request)
    const expired = sql`${this.createdAt} < now() - (${olderThanMs} * interval '1 millisecond')`
    const result = await this.db.delete(this.table).where(sql`${this.id} = ANY(ARRAY(SELECT ${this.id} FROM ${this.table} WHERE ${expired} LIMIT ${limit} FOR UPDATE SKIP LOCKED)) AND ${expired}`)
    return { deleted: getAffectedRows(result) }
  }
}

export function createDrizzlePgAuditRetention(db: DrizzleSessionLike, table: AnyPgTable): AuditRetentionPort {
  return new DrizzlePgAuditRetention(db, table)
}
