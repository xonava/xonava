import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import type { ExecutionScopeId } from "@xonava/core/domain"
import { validateSequencePrune, type SequencePruneRequest, type SequencePruneResult, type SequenceRetentionPort, type SequenceStore } from "@xonava/core/sequence"
import { isMySqlDeadlock } from "./mysqlUtils"
import { resolveMySqlTables, type MySqlTableOptions } from "./mysqlIdentifiers"
interface MySqlResult { insertId?: number }
export interface MySqlSequenceConnection { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]> }
/** Production table names; override per deployment through the store options. */
export const MYSQL_SEQUENCE_STORE_TABLES = Object.freeze({ sequences: "sequences" })
/**
 * The value of a counter row that exists but has allocated nothing yet. It is the largest `BIGINT UNSIGNED`, which a
 * counter never reaches (allocated values stay below 2^53), so it needs no schema change and `CHECK(value>0)` holds.
 * The first allocation turns it into 1; a rolled-back allocation restores it. Such a row is not a counter.
 */
export const MYSQL_SEQUENCE_UNALLOCATED = "18446744073709551615"
const NEXT_VALUE = `IF(value=${MYSQL_SEQUENCE_UNALLOCATED},1,value+1)`
export interface DrizzleMySqlSequenceStoreOptions extends MySqlTableOptions<keyof typeof MYSQL_SEQUENCE_STORE_TABLES> {
  /**
   * A pool or connection that is NOT enlisted in the allocating transaction (it autocommits). When given, the store creates
   * a missing counter row through it before the allocating statement runs, so the transaction only ever updates a row that
   * is already committed and two first allocations of one key can no longer deadlock behind a rolled-back inserter
   * (InnoDB error 1213). Without it, the first allocation of a key inserts the row inside the caller's transaction and
   * concurrent first allocations can deadlock when that transaction rolls back (whole-operation retry recovers).
   */
  readonly provision?: MySqlSequenceConnection
}
export class DrizzleMySqlSequenceStore implements SequenceStore, SequenceRetentionPort {
  private readonly database: string | undefined
  private readonly t: Readonly<Record<keyof typeof MYSQL_SEQUENCE_STORE_TABLES, string>>
  private readonly provision: MySqlSequenceConnection | undefined
  constructor(private readonly connection: MySqlSequenceConnection, options: DrizzleMySqlSequenceStoreOptions = {}) { this.t = resolveMySqlTables(MYSQL_SEQUENCE_STORE_TABLES, options); this.database = options.database; this.provision = options.provision }
  async next(scopeId: ExecutionScopeId, name: string, period: string): Promise<number> {
    const [result] = this.provision === undefined ? await this.allocateInsertingRow(scopeId, name, period) : await this.allocateExistingRow(this.provision, scopeId, name, period)
    const value = Number((result as MySqlResult).insertId); if (!Number.isSafeInteger(value) || value < 1) throw new Error("MySQL sequence allocation failed"); return value
  }
  private allocateInsertingRow(scopeId: ExecutionScopeId, name: string, period: string): Promise<[unknown, unknown]> {
    return this.connection.query(`INSERT INTO ${this.t.sequences}(scope_id,name,period,value) VALUES(?,?,?,LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE value=LAST_INSERT_ID(${NEXT_VALUE})`, [scopeId, name, period])
  }
  /** Reads without locking and inserts only a missing row, outside the transaction, so no lock or gap is held on it; then updates the committed row in the transaction. */
  private async allocateExistingRow(provision: MySqlSequenceConnection, scopeId: ExecutionScopeId, name: string, period: string): Promise<[unknown, unknown]> {
    const where = "scope_hash=UNHEX(SHA2(?,256)) AND scope_id=? AND name=? AND period=?"
    const key = [scopeId, scopeId, name, period]
    const [rows] = await provision.query(`SELECT 1 AS present FROM ${this.t.sequences} WHERE ${where} LIMIT 1`, key)
    if (!Array.isArray(rows) || rows.length === 0) await provision.query(`INSERT IGNORE INTO ${this.t.sequences}(scope_id,name,period,value) VALUES(?,?,?,${MYSQL_SEQUENCE_UNALLOCATED})`, [scopeId, name, period])
    const updated = await this.connection.query(`UPDATE ${this.t.sequences} SET value=LAST_INSERT_ID(${NEXT_VALUE}) WHERE ${where}`, key)
    if ((updated[0] as { affectedRows?: number }).affectedRows !== 1) throw new Error("MySQL sequence allocation failed")
    return updated
  }
  /**
   * Deletes up to `limit` counter rows of `name` whose period sorts before `beforePeriod` (the column is `ascii_bin`, so this is byte order, and the periods of one
   * sequence are fixed width). MySQL cannot LIMIT a multi-table DELETE, so the keys come from a derived table; the statement is idempotent, and overlapping prunes can deadlock, so it is repeated.
   */
  /** Dry run: how many counter rows `prune` would select now (this name, earlier periods), at most `cap`; reads only. */
  async countPrunable(request: SequencePruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { name, beforePeriod } = validateSequencePrune(request)
    const [result] = await this.connection.query(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${this.t.sequences} q WHERE q.name = ? AND q.period < ? AND ${notHeld(mysqlHoldTables(this.database), { scope: "q.scope_id" }, false)} LIMIT ?) selected`, [name, beforePeriod, request.cap])
    return pruneCountOf(Number((result as Array<{ n?: unknown }>)[0]?.n), request.cap)
  }
  async prune(request: SequencePruneRequest): Promise<SequencePruneResult> {
    const { name, beforePeriod, limit } = validateSequencePrune(request)
    const sql = `DELETE s FROM ${this.t.sequences} s JOIN (SELECT scope_hash, name, period FROM (SELECT q.scope_hash, q.name, q.period FROM ${this.t.sequences} q WHERE q.name = ? AND q.period < ? AND ${notHeld(mysqlHoldTables(this.database), { scope: "q.scope_id" })} LIMIT ?) picked) d ON s.scope_hash = d.scope_hash AND s.name = d.name AND s.period = d.period`
    for (let attempt = 0; ; attempt++) {
      try { const [result] = await this.connection.query(sql, [name, beforePeriod, limit]); return { deleted: Number((result as { affectedRows?: number }).affectedRows ?? 0) } } catch (error) { if (!isMySqlDeadlock(error) || attempt >= 5) throw error }
    }
  }

  static { explainMissingDomain(this.prototype, "mysql") }
}
/** DDL for this store, honouring the same database/table options as the store. */
export function mysqlSequenceSchemaSql(options: DrizzleMySqlSequenceStoreOptions = {}): string { const t = resolveMySqlTables(MYSQL_SEQUENCE_STORE_TABLES, options); return MYSQL_SEQUENCE_SCHEMA_SQL.replace("EXISTS sequences(", `EXISTS ${t.sequences}(`) }
export const MYSQL_SEQUENCE_SCHEMA_SQL = "CREATE TABLE IF NOT EXISTS sequences(scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,scope_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope_id,256))) STORED NOT NULL,name VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,period VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,value BIGINT UNSIGNED NOT NULL,PRIMARY KEY(scope_hash,name,period),CHECK(value>0)) ENGINE=InnoDB;"
