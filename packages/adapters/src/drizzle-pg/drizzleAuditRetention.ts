import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { getTableConfig } from "drizzle-orm/pg-core"
import { auditNotHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { getTableColumns, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import { pruneAuditChain, validateAuditPrune, type AuditKeyring, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import { createDrizzleAuditChainStore } from "../drizzle-shared/auditChainStore"
import { pgAuditChainDialect } from "./drizzleAuditChain"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { getAffectedRows } from "./pgUtils"

const TIMESTAMP_COLUMNS: ReadonlySet<string> = new Set(["PgTimestamp", "PgTimestampString"])

/** Opt-in tamper-evident chain: the keyring that signs prune markers, and the markers table. See docs/spec/audit-chain.md. */
export interface PgAuditRetentionChain { readonly keyring: AuditKeyring; readonly markers: AnyPgTable }

/**
 * Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a timestamp `createdAt`.
 * Without `chain`, rows that carry a seal or a link are never deleted (a plain delete would break their chain), only the unprotected ones.
 * With `chain`, the oldest expired prefix of each chain is deleted together with a signed marker, so the verifier reads it as a prune.
 */
export class DrizzlePgAuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn
  private readonly guard: SQL | undefined

  constructor(private readonly db: DrizzleSessionLike, private readonly table: AnyPgTable, private readonly chain?: PgAuditRetentionChain) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt || !TIMESTAMP_COLUMNS.has(columns.createdAt.columnType)) {
      throw new ConfigurationError("PostgreSQL audit retention requires an id column and a timestamp createdAt column")
    }
    this.id = columns.id
    this.createdAt = columns.createdAt
    this.guard = columns.seal && columns.chainSeq ? sql`${columns.seal} IS NULL AND ${columns.chainSeq} IS NULL` : undefined
  }

  /**
   * Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. ARRAY(...) runs the
   * SKIP LOCKED subquery once, so the limit bounds the delete and overlapping calls delete disjoint rows.
   */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const validated = validateAuditPrune(request)
    if (this.chain === undefined) return { deleted: await this.deleteExpired(this.guard, validated.olderThanMs, validated.limit) }
    const store = createDrizzleAuditChainStore({ dialect: pgAuditChainDialect(this.db as never), table: this.table, markers: this.chain.markers, deleteExpiredWhere: (extra, olderThanMs, limit) => this.deleteExpired(extra, olderThanMs, limit) })
    return { deleted: await pruneAuditChain(store, this.chain.keyring, validated) }
  }

  private async deleteExpired(extra: SQL | undefined, olderThanMs: number, limit: number): Promise<number> {
    const expired = sql`${this.createdAt} < now() - (${olderThanMs} * interval '1 millisecond') AND ${auditNotHeld(this.table, pgHoldTables(getTableConfig(this.table).schema))}`
    const result = await this.db.delete(this.table).where(sql`${this.id} = ANY(ARRAY(SELECT ${this.id} FROM ${this.table} WHERE ${expired}${extra === undefined ? sql`` : sql` AND ${extra}`} LIMIT ${limit} FOR UPDATE SKIP LOCKED)) AND ${expired}`)
    return getAffectedRows(result)
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}

export function createDrizzlePgAuditRetention(db: DrizzleSessionLike, table: AnyPgTable, chain?: PgAuditRetentionChain): AuditRetentionPort {
  return new DrizzlePgAuditRetention(db, table, chain)
}
