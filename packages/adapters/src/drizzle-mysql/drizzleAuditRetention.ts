import { getTableColumns, sql, type AnyColumn } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import { validateAuditPrune, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { getMySqlAffectedRows, isMySqlDeadlock } from "./mysqlUtils"

const TIMESTAMP_COLUMNS: ReadonlySet<string> = new Set(["MySqlDateTime", "MySqlDateTimeString", "MySqlTimestamp", "MySqlTimestampString"])
const DEADLOCK_RETRIES = 5
/** Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a datetime `createdAt`. */
export class DrizzleMySqlAuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn

  constructor(private readonly db: MySqlDatabaseLike, private readonly table: AnyMySqlTable) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt || !TIMESTAMP_COLUMNS.has(columns.createdAt.columnType)) {
      throw new ConfigurationError("MySQL audit retention requires an id column and a datetime or timestamp createdAt column")
    }
    this.id = columns.id
    this.createdAt = columns.createdAt
  }

  /**
   * Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock (the session must run
   * in UTC, as for every MySQL store). A deadlock with a concurrent prune is retried.
   */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const { olderThanMs, limit } = validateAuditPrune(request)
    // The limit is a validated integer, inlined because server-side prepared LIMIT parameters reject some numeric types.
    const where = sql`${this.createdAt} < TIMESTAMPADD(MICROSECOND, ${-olderThanMs} * 1000, CURRENT_TIMESTAMP(3)) ORDER BY ${this.id} LIMIT ${sql.raw(String(limit))}`
    for (let attempt = 0; ; attempt++) {
      try {
        return { deleted: getMySqlAffectedRows(await this.db.delete(this.table).where(where)) }
      } catch (error) {
        if (isMySqlDeadlock(error) && attempt < DEADLOCK_RETRIES) continue
        throw error
      }
    }
  }
}

export function createDrizzleMySqlAuditRetention(db: MySqlDatabaseLike, table: AnyMySqlTable): AuditRetentionPort {
  return new DrizzleMySqlAuditRetention(db, table)
}
