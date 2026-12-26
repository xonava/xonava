import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { auditNotHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { getTableColumns, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import { pruneAuditChain, validateAuditPrune, type AuditKeyring, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import { createDrizzleAuditChainStore } from "../drizzle-shared/auditChainStore"
import { mySqlAuditChainDialect } from "./drizzleAuditChain"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { getMySqlAffectedRows, isMySqlDeadlock } from "./mysqlUtils"

const TIMESTAMP_COLUMNS: ReadonlySet<string> = new Set(["MySqlDateTime", "MySqlDateTimeString", "MySqlTimestamp", "MySqlTimestampString"])
const DEADLOCK_RETRIES = 5
/** Opt-in tamper-evident chain: the keyring that signs prune markers, and the markers table. See docs/spec/audit-chain.md. */
export interface MySqlAuditRetentionChain { readonly keyring: AuditKeyring; readonly markers: AnyMySqlTable }

/**
 * Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a datetime `createdAt`.
 * Without `chain`, rows that carry a seal or a link are never deleted (a plain delete would break their chain), only the unprotected ones.
 * With `chain`, the oldest expired prefix of each chain is deleted together with a signed marker, so the verifier reads it as a prune.
 */
export class DrizzleMySqlAuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn
  private readonly guard: SQL | undefined

  constructor(private readonly db: MySqlDatabaseLike, private readonly table: AnyMySqlTable, private readonly chain?: MySqlAuditRetentionChain) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt || !TIMESTAMP_COLUMNS.has(columns.createdAt.columnType)) {
      throw new ConfigurationError("MySQL audit retention requires an id column and a datetime or timestamp createdAt column")
    }
    this.id = columns.id
    this.createdAt = columns.createdAt
    this.guard = columns.seal && columns.chainSeq ? sql`${columns.seal} IS NULL AND ${columns.chainSeq} IS NULL` : undefined
  }

  /**
   * Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock (the session must run
   * in UTC, as for every MySQL store). A deadlock with a concurrent prune is retried.
   */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const validated = validateAuditPrune(request)
    if (this.chain === undefined) return { deleted: await this.deleteExpired(this.guard, validated.olderThanMs, validated.limit) }
    const store = createDrizzleAuditChainStore({ dialect: mySqlAuditChainDialect(this.db as never), table: this.table, markers: this.chain.markers, deleteExpiredWhere: (extra, olderThanMs, limit) => this.deleteExpired(extra, olderThanMs, limit) })
    return { deleted: await pruneAuditChain(store, this.chain.keyring, validated) }
  }

  private async deleteExpired(extra: SQL | undefined, olderThanMs: number, limit: number): Promise<number> {
    // The limit is a validated integer, inlined because server-side prepared LIMIT parameters reject some numeric types.
    const where = sql`${this.createdAt} < TIMESTAMPADD(MICROSECOND, ${-olderThanMs} * 1000, UTC_TIMESTAMP(3)) AND ${auditNotHeld(this.table, mysqlHoldTables(getTableConfig(this.table).schema))}${extra === undefined ? sql`` : sql` AND ${extra}`} ORDER BY ${this.id} LIMIT ${sql.raw(String(limit))}`
    for (let attempt = 0; ; attempt++) {
      try {
        return getMySqlAffectedRows(await this.db.delete(this.table).where(where))
      } catch (error) {
        if (isMySqlDeadlock(error) && attempt < DEADLOCK_RETRIES) continue
        throw error
      }
    }
  }

  static { explainMissingDomain(this.prototype, "mysql") }
}

export function createDrizzleMySqlAuditRetention(db: MySqlDatabaseLike, table: AnyMySqlTable, chain?: MySqlAuditRetentionChain): AuditRetentionPort {
  return new DrizzleMySqlAuditRetention(db, table, chain)
}
