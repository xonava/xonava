import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import {
  quotaReceiptId, quotaRefusal, quotaState, quotaWindowEnd, replayQuotaReceipt, validateQuotaPrune,
  type QuotaDecision, type QuotaInspectRequest, type QuotaPort, type QuotaPruneRequest, type QuotaPruneResult, type QuotaReleaseRequest, type QuotaReleaseResult, type QuotaRequest, type QuotaRetentionPort,
} from "@xonava/core/quota"
import type { Pool } from "mysql2/promise"
import { isUniqueViolation } from "../drizzle-shared/errors"
import { mysqlHoldTables, notHeld } from "../drizzle-shared/holdGuard"
import { QUOTA_ATTEMPTS, quotaAllowed, quotaInspection, quotaPause, quotaWork, RECEIPT_COLUMNS, storedReceipt, storedWindow, type QuotaRow } from "../drizzle-shared/quotaStore"
import { resolveMySqlTables, type MySqlTableOptions } from "./mysqlIdentifiers"
import { getMySqlAffectedRows, isMySqlDeadlock, retryOnMySqlDeadlock } from "./mysqlUtils"

/** Production table names; override per deployment through the store options. */
export const MYSQL_QUOTA_STORE_TABLES = Object.freeze({ quotaWindows: "quota_windows", quotaReceipts: "quota_receipts" })
export type DrizzleMySqlQuotaStoreOptions = MySqlTableOptions<keyof typeof MYSQL_QUOTA_STORE_TABLES>

/** The database clock in epoch milliseconds, whatever the session time zone. */
const NOW_MS = "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3)) DIV 1000)"

type Query = (sql: string, values: unknown[]) => Promise<unknown>
const rowsOf = (result: unknown): QuotaRow[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as QuotaRow[]

/**
 * Quota counters on MySQL. MySQL cannot return the row it changed, so a consumption is a short transaction of its own on one connection of
 * the pool: it locks the counter first and reads, checks and writes only after that.
 */
export class DrizzleMySqlQuotaStore implements Required<QuotaPort>, Required<QuotaRetentionPort> {
  private readonly t: Readonly<Record<keyof typeof MYSQL_QUOTA_STORE_TABLES, string>>
  private readonly database: string | undefined

  constructor(private readonly pool: Pick<Pool, "query" | "getConnection">, options: DrizzleMySqlQuotaStoreOptions = {}) {
    this.t = resolveMySqlTables(MYSQL_QUOTA_STORE_TABLES, options)
    this.database = options.database
  }

  /**
   * Runs `work` in a transaction that commits only when `work` says so, again after a deadlock or a lost race for a key. `known` runs before
   * each attempt, outside the transaction and without a lock; an answer from it ends the call.
   */
  private async atomically<T>(work: (query: Query) => Promise<{ readonly commit: boolean; readonly value: T }>, known: () => Promise<T | undefined>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const answer = await known()
      if (answer !== undefined) return answer
      const connection = await this.pool.getConnection()
      try {
        await connection.beginTransaction()
        const { commit, value } = await work((sql, values) => connection.query(sql, values))
        if (commit) await connection.commit(); else await connection.rollback()
        connection.release()
        return value
      } catch (error) {
        // A connection whose rollback fails is in an unknown state, so it does not go back to the pool.
        try { await connection.rollback(); connection.release() } catch { connection.destroy() }
        if (attempt >= QUOTA_ATTEMPTS || !(isMySqlDeadlock(error) || isUniqueViolation(error, "mysql"))) throw error
        await quotaPause(attempt)
      }
    }
  }

  /** A read outside any transaction. */
  private readonly read: Query = (sql, values) => this.pool.query(sql, values)

  private async receiptOf(query: Query, receiptId: string | null, lock = "") {
    if (receiptId === null) return undefined
    return storedReceipt(rowsOf(await query(`SELECT ${RECEIPT_COLUMNS} FROM ${this.t.quotaReceipts} WHERE receipt_key = ?${lock}`, [receiptId]))[0])
  }

  async consume(input: QuotaRequest): Promise<QuotaDecision> {
    const { request, bucket, scopeId, receiptId } = quotaWork(input)
    const { amount, limit, windowMs, quotaKey } = request
    const known = async (): Promise<QuotaDecision | undefined> => {
      const receipt = await this.receiptOf(this.read, receiptId)
      if (receipt !== undefined) return replayQuotaReceipt(request, bucket, receipt)
      if (amount <= limit) return undefined
      // More than the whole limit never fits, so no counter is created for it.
      const state = await this.inspect(request)
      return quotaRefusal(limit, state.used, state.resetAt)
    }
    return this.atomically<QuotaDecision>(async (query) => {
      await query(`INSERT INTO ${this.t.quotaWindows} (bucket, scope_id, quota_key, used, reset_at_ms) VALUES (?, ?, ?, 0, 0) ON DUPLICATE KEY UPDATE bucket = VALUES(bucket)`, [bucket, scopeId, quotaKey])
      // The clock is read after the lock is held, so a wait over the edge of a window counts in the new one.
      const row = rowsOf(await query(`SELECT used, reset_at_ms, ${NOW_MS} AS now_ms FROM ${this.t.quotaWindows} WHERE bucket = ? FOR UPDATE`, [bucket]))[0]
      const receipt = await this.receiptOf(query, receiptId)
      if (receipt !== undefined) return { commit: false, value: replayQuotaReceipt(request, bucket, receipt) }
      const stored = storedWindow(row)!
      const end = quotaWindowEnd(Number(row!.now_ms), windowMs)
      const current = stored.resetAt >= end ? stored : { used: 0, resetAt: end }
      if (current.used + amount > limit) return { commit: false, value: quotaRefusal(limit, current.used, current.resetAt) }
      const used = current.used + amount
      await query(`UPDATE ${this.t.quotaWindows} SET used = ?, reset_at_ms = ? WHERE bucket = ?`, [used, current.resetAt, bucket])
      if (receiptId !== null) {
        await query(`INSERT INTO ${this.t.quotaReceipts} (receipt_key, scope_id, bucket, amount, quota_limit, used, reset_at_ms, released) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`, [receiptId, scopeId, bucket, amount, limit, used, current.resetAt])
      }
      return { commit: true, value: quotaAllowed(limit, used, current.resetAt) }
    }, known)
  }

  async inspect(input: QuotaInspectRequest): Promise<QuotaDecision> {
    const { request, bucket } = quotaInspection(input)
    const row = rowsOf(await this.pool.query(`SELECT ${NOW_MS} AS now_ms, w.used, w.reset_at_ms FROM (SELECT 1 AS one) o LEFT JOIN ${this.t.quotaWindows} w ON w.bucket = ?`, [bucket]))[0]
    return quotaState(request, storedWindow(row), Number(row?.now_ms))
  }

  async release(request: QuotaReleaseRequest): Promise<QuotaReleaseResult> {
    const receiptId = quotaReceiptId(request)
    const found = await this.receiptOf(this.read, receiptId)
    if (found === undefined || found.released) return { released: false }
    return this.atomically<QuotaReleaseResult>(async (query) => {
      // The counter first, then the receipt: the same order as a consumption, so the two cannot deadlock.
      const row = rowsOf(await query(`SELECT used, reset_at_ms, ${NOW_MS} AS now_ms FROM ${this.t.quotaWindows} WHERE bucket = ? FOR UPDATE`, [found.bucket]))[0]
      const receipt = await this.receiptOf(query, receiptId, " FOR UPDATE")
      if (receipt === undefined || receipt.released) return { commit: false, value: { released: false } }
      await query(`UPDATE ${this.t.quotaReceipts} SET released = 1 WHERE receipt_key = ?`, [receiptId])
      const stored = storedWindow(row)
      const open = stored !== undefined && stored.resetAt === receipt.resetAt && stored.resetAt > Number(row!.now_ms)
      if (open) await query(`UPDATE ${this.t.quotaWindows} SET used = used - ? WHERE bucket = ?`, [receipt.amount, found.bucket])
      return { commit: true, value: { released: open } }
    }, async () => undefined)
  }

  private expired(lock: boolean): string {
    return `q.reset_at_ms <= CAST(${NOW_MS} AS SIGNED) - ? AND ${notHeld(mysqlHoldTables(this.database), { scope: "q.scope_id" }, lock)}`
  }

  /** Deletes up to `limit` finished receipts, then counters. MySQL cannot LIMIT a multi-table DELETE, so the keys come from a derived table. */
  async prune(request: QuotaPruneRequest): Promise<QuotaPruneResult> {
    const { olderThanMs, limit } = validateQuotaPrune(request)
    let deleted = 0
    for (const [table, key] of [[this.t.quotaReceipts, "receipt_key"], [this.t.quotaWindows, "bucket"]] as const) {
      if (deleted >= limit) break
      const sql = `DELETE s FROM ${table} s JOIN (SELECT ${key} FROM (SELECT q.${key} FROM ${table} q WHERE ${this.expired(true)} ORDER BY q.reset_at_ms LIMIT ?) picked) d ON s.${key} = d.${key} WHERE s.reset_at_ms <= CAST(${NOW_MS} AS SIGNED) - ?`
      deleted += getMySqlAffectedRows(await retryOnMySqlDeadlock(() => this.pool.query(sql, [olderThanMs, limit - deleted, olderThanMs]), QUOTA_ATTEMPTS))
    }
    return { deleted }
  }

  async countPrunable(request: QuotaPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateQuotaPrune(request)
    const selected = (table: string) => `(SELECT 1 FROM ${table} q WHERE ${this.expired(false)} LIMIT ?)`
    const rows = rowsOf(await this.pool.query(`SELECT COUNT(*) AS n FROM (${selected(this.t.quotaReceipts)} UNION ALL ${selected(this.t.quotaWindows)}) selected`, [olderThanMs, request.cap, olderThanMs, request.cap]))
    return pruneCountOf(Number(rows[0]?.n), request.cap)
  }

  static { explainMissingDomain(this.prototype, "mysql") }
}

const SCOPE = "VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL"
const HASH = "CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL"

/** DDL for this store, honouring the same database and table options as the store; the reference migration `0027_quotas` creates the same tables. */
export function mysqlQuotaSchemaSql(options: DrizzleMySqlQuotaStoreOptions = {}): readonly string[] {
  const t = resolveMySqlTables(MYSQL_QUOTA_STORE_TABLES, options)
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS ${t.quotaWindows} (bucket ${HASH}, scope_id ${SCOPE}, quota_key VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL, used BIGINT NOT NULL, reset_at_ms BIGINT NOT NULL, PRIMARY KEY (bucket), KEY quota_windows_reset_idx (reset_at_ms), CHECK (used >= 0)) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS ${t.quotaReceipts} (receipt_key ${HASH}, scope_id ${SCOPE}, bucket ${HASH}, amount BIGINT NOT NULL, quota_limit BIGINT NOT NULL, used BIGINT NOT NULL, reset_at_ms BIGINT NOT NULL, released INT NOT NULL, PRIMARY KEY (receipt_key), KEY quota_receipts_reset_idx (reset_at_ms)) ENGINE=InnoDB`,
  ])
}
