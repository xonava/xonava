import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { auditNotHeld, D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import { getTableColumns, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { pruneAuditChain, validateAuditPrune, type AuditKeyring, type AuditPruneRequest, type AuditPruneResult, type AuditRetentionPort } from "@xonava/core/events"
import { createDrizzleAuditChainStore } from "../drizzle-shared/auditChainStore"
import { d1AuditChainDialect } from "./drizzleAuditChain"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { d1ColumnCutoff, getAffectedRows } from "./d1Utils"

const UNSUPPORTED_CREATED_AT = "D1 audit retention requires a text, integer or timestamp createdAt column"

/** Opt-in tamper-evident chain: the keyring that signs prune markers, and the markers table. See docs/spec/audit-chain.md. */
export interface D1AuditRetentionChain { readonly keyring: AuditKeyring; readonly markers: AnySQLiteTable }

/**
 * Deletes old audit rows from the table an audit sink writes to. It needs an `id` column and a `createdAt` column holding
 * ISO-8601 UTC text (as `Date.prototype.toISOString` writes), epoch milliseconds, or a drizzle integer timestamp.
 * Without `chain`, rows that carry a seal or a link are never deleted (a plain delete would break their chain), only the unprotected ones.
 * With `chain`, the oldest expired prefix of each chain is deleted together with a signed marker, so the verifier reads it as a prune.
 */
export class DrizzleD1AuditRetention implements AuditRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn
  private readonly guard: SQL | undefined

  constructor(private readonly db: DrizzleSessionLike, private readonly table: AnySQLiteTable, private readonly chain?: D1AuditRetentionChain) {
    const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt) throw new ConfigurationError("D1 audit retention requires an id column and a createdAt column")
    d1ColumnCutoff(columns.createdAt, 1, UNSUPPORTED_CREATED_AT)
    this.id = columns.id
    this.createdAt = columns.createdAt
    this.guard = columns.seal && columns.chainSeq ? sql`${columns.seal} IS NULL AND ${columns.chainSeq} IS NULL` : undefined
  }

  /** Deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. */
  async prune(request: AuditPruneRequest): Promise<AuditPruneResult> {
    const validated = validateAuditPrune(request)
    if (this.chain === undefined) return { deleted: await this.deleteExpired(this.guard, validated.olderThanMs, validated.limit) }
    const store = createDrizzleAuditChainStore({ dialect: d1AuditChainDialect(this.db as never), table: this.table, markers: this.chain.markers, deleteExpiredWhere: (extra, olderThanMs, limit) => this.deleteExpired(extra, olderThanMs, limit) })
    return { deleted: await pruneAuditChain(store, this.chain.keyring, validated) }
  }

  private async deleteExpired(extra: SQL | undefined, olderThanMs: number, limit: number): Promise<number> {
    const expired = sql`${this.createdAt} < ${d1ColumnCutoff(this.createdAt, olderThanMs, UNSUPPORTED_CREATED_AT)} AND ${auditNotHeld(this.table, D1_HOLD_TABLES)}`
    const result = await this.db.delete(this.table).where(sql`${this.id} IN (SELECT ${this.id} FROM ${this.table} WHERE ${expired}${extra === undefined ? sql`` : sql` AND ${extra}`} LIMIT ${limit}) AND ${expired}`)
    return getAffectedRows(result)
  }

  static { explainMissingDomain(this.prototype, "d1") }
}

export function createDrizzleD1AuditRetention(db: DrizzleSessionLike, table: AnySQLiteTable, chain?: D1AuditRetentionChain): AuditRetentionPort {
  return new DrizzleD1AuditRetention(db, table, chain)
}
