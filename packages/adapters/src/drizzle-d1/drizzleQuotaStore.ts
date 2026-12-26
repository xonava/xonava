import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import {
  quotaReceiptId, quotaRefusal, quotaState, replayQuotaReceipt, validateQuotaPrune,
  type QuotaDecision, type QuotaInspectRequest, type QuotaPort, type QuotaPruneRequest, type QuotaPruneResult, type QuotaReleaseRequest, type QuotaReleaseResult, type QuotaRequest, type QuotaRetentionPort,
} from "@xonava/core/quota"
import { D1_HOLD_TABLES, notHeld } from "../drizzle-shared/holdGuard"
import { quotaAllowed, quotaInspection, quotaWork, RECEIPT_COLUMNS, storedReceipt, storedWindow, type QuotaRow } from "../drizzle-shared/quotaStore"

interface D1QuotaResult { readonly results?: unknown[]; readonly meta?: { readonly changes?: number } }
export interface D1QuotaStatement { bind(...values: unknown[]): D1QuotaStatement; first<T = Record<string, unknown>>(): Promise<T | null>; run(): Promise<D1QuotaResult> }
export interface D1QuotaDatabase { prepare(sql: string): D1QuotaStatement; batch(statements: D1QuotaStatement[]): Promise<D1QuotaResult[]> }

/** One statement sees one value of this clock. */
const NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
const WINDOWS = "framework_quota_windows"
const RECEIPTS = "framework_quota_receipts"

// D1 binds every number as a floating point number, so each one is cast before it takes part in integer arithmetic.
const TAKE = `INSERT INTO ${WINDOWS} (bucket, scope_id, quota_key, used, reset_at_ms)
  SELECT ?, ?, ?, CAST(? AS INTEGER), (${NOW_MS} / CAST(? AS INTEGER)) * CAST(? AS INTEGER) + CAST(? AS INTEGER)
  WHERE ? <= ? AND NOT EXISTS (SELECT 1 FROM ${RECEIPTS} WHERE receipt_key = ?)
  ON CONFLICT (bucket) DO UPDATE SET
    used = CASE WHEN excluded.reset_at_ms > reset_at_ms THEN excluded.used ELSE used + excluded.used END,
    reset_at_ms = MAX(excluded.reset_at_ms, reset_at_ms)
  WHERE excluded.reset_at_ms > reset_at_ms OR used + excluded.used <= CAST(? AS INTEGER)
  RETURNING used, reset_at_ms`
/** Runs only when the statement before it counted (`changes()`). */
const KEEP = `INSERT INTO ${RECEIPTS} (receipt_key, scope_id, bucket, amount, quota_limit, used, reset_at_ms, released)
  SELECT ?, scope_id, bucket, CAST(? AS INTEGER), CAST(? AS INTEGER), used, reset_at_ms, 0 FROM ${WINDOWS} WHERE bucket = ? AND ? IS NOT NULL AND changes() = 1`
const LOOK = `SELECT ${NOW_MS} AS now_ms, w.used, w.reset_at_ms, r.* FROM (SELECT 1) one
  LEFT JOIN ${WINDOWS} w ON w.bucket = ?
  LEFT JOIN (SELECT ${RECEIPT_COLUMNS} FROM ${RECEIPTS} WHERE receipt_key = ?) r ON 1 = 1`

/** Quota counters on D1 and libSQL. A consumption is one batch, which the database runs as one transaction with no other write in between. */
export class DrizzleD1QuotaStore implements Required<QuotaPort>, Required<QuotaRetentionPort> {
  constructor(private readonly db: D1QuotaDatabase) {}

  async consume(input: QuotaRequest): Promise<QuotaDecision> {
    const { request, bucket, scopeId, receiptId } = quotaWork(input)
    const { amount, limit, windowMs, quotaKey } = request
    const [taken, , look] = await this.db.batch([
      this.db.prepare(TAKE).bind(bucket, scopeId, quotaKey, amount, windowMs, windowMs, windowMs, amount, limit, receiptId, limit),
      this.db.prepare(KEEP).bind(receiptId, amount, limit, bucket, receiptId),
      this.db.prepare(LOOK).bind(bucket, receiptId),
    ])
    const counted = storedWindow(taken?.results?.[0] as QuotaRow | undefined)
    if (counted !== undefined) return quotaAllowed(limit, counted.used, counted.resetAt)
    const row = look?.results?.[0] as QuotaRow | undefined
    const receipt = storedReceipt(row)
    if (receipt !== undefined) return replayQuotaReceipt(request, bucket, receipt)
    const stored = storedWindow(row)
    // A counter that has room for this amount cannot have refused it, unless its window was over or the amount is above the whole limit.
    if (stored !== undefined && stored.used + amount > limit && amount <= limit) return quotaRefusal(limit, stored.used, stored.resetAt)
    const state = quotaState(request, stored, Number(row?.now_ms))
    return quotaRefusal(limit, state.used, state.resetAt)
  }

  async inspect(input: QuotaInspectRequest): Promise<QuotaDecision> {
    const { request, bucket } = quotaInspection(input)
    const row = await this.db.prepare(LOOK).bind(bucket, null).first()
    return quotaState(request, storedWindow(row ?? undefined), Number(row?.now_ms))
  }

  async release(request: QuotaReleaseRequest): Promise<QuotaReleaseResult> {
    const receiptId = quotaReceiptId(request)
    const [back] = await this.db.batch([
      this.db.prepare(`UPDATE ${WINDOWS} SET used = used - r.amount FROM (SELECT bucket AS r_bucket, amount, reset_at_ms AS r_reset FROM ${RECEIPTS} WHERE receipt_key = ? AND released = 0) r WHERE bucket = r.r_bucket AND reset_at_ms = r.r_reset AND reset_at_ms > ${NOW_MS} RETURNING bucket`).bind(receiptId),
      this.db.prepare(`UPDATE ${RECEIPTS} SET released = 1 WHERE receipt_key = ? AND released = 0`).bind(receiptId),
    ])
    return { released: (back?.results?.length ?? 0) === 1 }
  }

  private expired(table: string): string {
    return `reset_at_ms <= ${NOW_MS} - CAST(? AS INTEGER) AND ${notHeld(D1_HOLD_TABLES, { scope: `${table}.scope_id` })}`
  }

  /** Deletes up to `limit` finished receipts, then counters. */
  async prune(request: QuotaPruneRequest): Promise<QuotaPruneResult> {
    const { olderThanMs, limit } = validateQuotaPrune(request)
    let deleted = 0
    for (const [table, key] of [[RECEIPTS, "receipt_key"], [WINDOWS, "bucket"]] as const) {
      if (deleted >= limit) break
      const result = await this.db.prepare(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${this.expired(table)} ORDER BY reset_at_ms LIMIT ?)`).bind(olderThanMs, limit - deleted).run()
      deleted += result.meta?.changes ?? 0
    }
    return { deleted }
  }

  async countPrunable(request: QuotaPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateQuotaPrune(request)
    const selected = (table: string) => `SELECT * FROM (SELECT 1 FROM ${table} WHERE ${this.expired(table)} LIMIT ?)`
    const row = await this.db.prepare(`SELECT count(*) AS n FROM (${selected(RECEIPTS)} UNION ALL ${selected(WINDOWS)})`).bind(olderThanMs, request.cap, olderThanMs, request.cap).first<{ n: number }>()
    return pruneCountOf(Number(row?.n), request.cap)
  }

  static { explainMissingDomain(this.prototype, "d1") }
}

/** DDL for this store, as the reference migration `0026_quotas` creates it (one statement per line). */
export const D1_QUOTA_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS framework_quota_windows (bucket TEXT PRIMARY KEY, scope_id TEXT NOT NULL, quota_key TEXT NOT NULL, used INTEGER NOT NULL, reset_at_ms INTEGER NOT NULL, CONSTRAINT framework_quota_windows_used_check CHECK (used >= 0));
CREATE INDEX IF NOT EXISTS framework_quota_windows_reset_idx ON framework_quota_windows (reset_at_ms);
CREATE TABLE IF NOT EXISTS framework_quota_receipts (receipt_key TEXT PRIMARY KEY, scope_id TEXT NOT NULL, bucket TEXT NOT NULL, amount INTEGER NOT NULL, quota_limit INTEGER NOT NULL, used INTEGER NOT NULL, reset_at_ms INTEGER NOT NULL, released INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS framework_quota_receipts_reset_idx ON framework_quota_receipts (reset_at_ms);`
