import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { RetryablePersistenceError } from "@xonava/core/domain"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import {
  quotaReceiptId, quotaRefusal, quotaState, replayQuotaReceipt, validateQuotaPrune,
  type QuotaDecision, type QuotaInspectRequest, type QuotaPort, type QuotaPruneRequest, type QuotaPruneResult, type QuotaReleaseRequest, type QuotaReleaseResult, type QuotaRequest, type QuotaRetentionPort,
} from "@xonava/core/quota"
import { classifyPersistenceFailure } from "../drizzle-shared/errors"
import { notHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { QUOTA_ATTEMPTS, quotaAllowed, quotaInspection, quotaPause, quotaWork, RECEIPT_COLUMNS, storedReceipt, storedWindow } from "../drizzle-shared/quotaStore"
import type { PgTemporalClient } from "./drizzleTemporalHistoryStore"
import { pgSchemaName } from "./pgSchemaName"

/** The database clock in epoch milliseconds, read while the statement runs and not when its transaction began. */
const NOW_MS = "floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint"
/** The clock of a prune: fixed for the statement, so the index on the window end can serve the comparison. It is never ahead of `NOW_MS`. */
const PRUNE_NOW_MS = "floor(extract(epoch FROM now()) * 1000)::bigint"
/** Failures after which the statement left nothing behind and may run again: a lost race for a key, a deadlock, a serialization failure. */
const RACES: ReadonlySet<string> = new Set(["unique_violation", "deadlock", "serialization_failure"])

/**
 * Quota counters on PostgreSQL. A consumption is one statement: it locks the counter, checks the limit against the locked value, counts, and
 * keeps the receipt of its idempotency key. Pass the pool, not the client of an open transaction: a counter is shared by many requests, and
 * its lock would be held until that transaction ends.
 */
export class DrizzlePgQuotaStore implements Required<QuotaPort>, Required<QuotaRetentionPort> {
  private readonly windows: string
  private readonly receipts: string

  constructor(private readonly db: PgTemporalClient, private readonly schema = "public") {
    pgSchemaName(schema)
    this.windows = `${schema}.quota_windows`
    this.receipts = `${schema}.quota_receipts`
  }

  async consume(input: QuotaRequest): Promise<QuotaDecision> {
    const { request, bucket, scopeId, receiptId } = quotaWork(input)
    const { amount, limit, windowMs, quotaKey } = request
    // `ON CONFLICT DO UPDATE` checks its WHERE against the newest version of the row, under its lock. A window end older than the stored one
    // (a statement that waited over the edge, a clock that stepped back) counts in the stored window.
    const sql = `WITH seen AS (SELECT ${RECEIPT_COLUMNS} FROM ${this.receipts} WHERE receipt_key = $1::text),
      taken AS (
        INSERT INTO ${this.windows} AS w (bucket, scope_id, quota_key, used, reset_at_ms)
        SELECT $2::text, $3::text, $4::text, $5::bigint, (c.now_ms / $7::bigint) * $7::bigint + $7::bigint FROM (SELECT ${NOW_MS} AS now_ms) c
        WHERE $5::bigint <= $6::bigint AND NOT EXISTS (SELECT 1 FROM seen)
        ON CONFLICT (bucket) DO UPDATE SET
          used = CASE WHEN excluded.reset_at_ms > w.reset_at_ms THEN excluded.used ELSE w.used + excluded.used END,
          reset_at_ms = GREATEST(excluded.reset_at_ms, w.reset_at_ms)
        WHERE excluded.reset_at_ms > w.reset_at_ms OR w.used + excluded.used <= $6::bigint
        RETURNING used, reset_at_ms),
      kept AS (
        INSERT INTO ${this.receipts} (receipt_key, scope_id, bucket, amount, quota_limit, used, reset_at_ms, released)
        SELECT $1::text, $3::text, $2::text, $5::bigint, $6::bigint, used, reset_at_ms, 0 FROM taken WHERE $1::text IS NOT NULL)
      SELECT taken.used, taken.reset_at_ms, seen.* FROM (SELECT 1) one LEFT JOIN taken ON true LEFT JOIN seen ON true`
    for (let attempt = 1; ; attempt++) {
      let row: Record<string, unknown> | undefined
      try {
        row = (await this.db.query(sql, [receiptId, bucket, scopeId, quotaKey, amount, limit, windowMs])).rows[0]
      } catch (error) {
        if (attempt >= QUOTA_ATTEMPTS || !RACES.has(classifyPersistenceFailure(error, "postgresql"))) throw error
        await quotaPause(attempt)
        continue
      }
      const receipt = storedReceipt(row)
      if (receipt !== undefined) return replayQuotaReceipt(request, bucket, receipt)
      const taken = storedWindow(row)
      if (taken !== undefined) return quotaAllowed(limit, taken.used, taken.resetAt)
      // Nothing was written. The statement's own snapshot may be older than the usage that refused it, so the reason is read now.
      const state = await this.inspect(request)
      if (state.used + amount > limit) return quotaRefusal(limit, state.used, state.resetAt)
      if (attempt >= QUOTA_ATTEMPTS) throw new RetryablePersistenceError("PostgreSQL quota consumption lost every race for its counter, so nothing was counted. Fix: retry the request.")
      await quotaPause(attempt)
    }
  }

  async inspect(input: QuotaInspectRequest): Promise<QuotaDecision> {
    const { request, bucket } = quotaInspection(input)
    const result = await this.db.query(`SELECT ${NOW_MS} AS now_ms, w.used, w.reset_at_ms FROM (SELECT 1) one LEFT JOIN ${this.windows} w ON w.bucket = $1`, [bucket])
    return quotaState(request, storedWindow(result.rows[0]), Number(result.rows[0]?.now_ms))
  }

  async release(request: QuotaReleaseRequest): Promise<QuotaReleaseResult> {
    const receiptId = quotaReceiptId(request)
    const sql = `WITH r AS (UPDATE ${this.receipts} SET released = 1 WHERE receipt_key = $1 AND released = 0 RETURNING bucket, amount, reset_at_ms),
      back AS (UPDATE ${this.windows} w SET used = w.used - r.amount FROM r WHERE w.bucket = r.bucket AND w.reset_at_ms = r.reset_at_ms AND w.reset_at_ms > ${NOW_MS} RETURNING 1)
      SELECT count(*)::int AS n FROM back`
    for (let attempt = 1; ; attempt++) {
      try {
        return { released: Number((await this.db.query(sql, [receiptId])).rows[0]?.n) === 1 }
      } catch (error) {
        if (attempt >= QUOTA_ATTEMPTS || !RACES.has(classifyPersistenceFailure(error, "postgresql"))) throw error
        await quotaPause(attempt)
      }
    }
  }

  private expired(table: string, lock: boolean): string {
    return `reset_at_ms <= ${PRUNE_NOW_MS} - $1::bigint AND ${notHeld(pgHoldTables(this.schema), { scope: `${table}.scope_id` }, lock)}`
  }

  /** Deletes up to `limit` finished receipts, then counters. The outer condition is checked again on the locked row, so a counter that just started a new window stays. */
  async prune(request: QuotaPruneRequest): Promise<QuotaPruneResult> {
    const { olderThanMs, limit } = validateQuotaPrune(request)
    let deleted = 0
    for (const [table, key] of [[this.receipts, "receipt_key"], [this.windows, "bucket"]] as const) {
      if (deleted >= limit) break
      const result = await this.db.query(
        `WITH gone AS (DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${this.expired(table, true)} ORDER BY reset_at_ms LIMIT $2) AND reset_at_ms <= ${PRUNE_NOW_MS} - $1::bigint RETURNING 1) SELECT count(*)::int AS deleted FROM gone`,
        [olderThanMs, limit - deleted],
      )
      deleted += Number(result.rows[0]?.deleted ?? 0)
    }
    return { deleted }
  }

  async countPrunable(request: QuotaPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateQuotaPrune(request)
    const selected = (table: string) => `(SELECT 1 FROM ${table} WHERE ${this.expired(table, false)} LIMIT $2)`
    const result = await this.db.query(`SELECT count(*)::int AS n FROM (${selected(this.receipts)} UNION ALL ${selected(this.windows)}) AS selected`, [olderThanMs, request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}

/** DDL for this store in the given schema, as the reference migration `0025_quotas` creates it. */
export function postgresQuotaSchemaSql(schema = "public"): string {
  pgSchemaName(schema)
  return `CREATE TABLE IF NOT EXISTS ${schema}.quota_windows (bucket text PRIMARY KEY, scope_id text NOT NULL, quota_key text NOT NULL, used bigint NOT NULL, reset_at_ms bigint NOT NULL, CONSTRAINT quota_windows_used_check CHECK (used >= 0));
CREATE INDEX IF NOT EXISTS quota_windows_reset_idx ON ${schema}.quota_windows (reset_at_ms);
CREATE TABLE IF NOT EXISTS ${schema}.quota_receipts (receipt_key text PRIMARY KEY, scope_id text NOT NULL, bucket text NOT NULL, amount bigint NOT NULL, quota_limit bigint NOT NULL, used bigint NOT NULL, reset_at_ms bigint NOT NULL, released integer NOT NULL);
CREATE INDEX IF NOT EXISTS quota_receipts_reset_idx ON ${schema}.quota_receipts (reset_at_ms);`
}
