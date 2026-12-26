import { resolveNumberSetting } from "@xonava/core/domain"
import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { D1_HOLD_TABLES, notHeld } from "../drizzle-shared/holdGuard"
import { uuidv7 } from "uuidv7"
import { assertDeliveryPruneSpec, deliveryPruneCutoff, type AtomicRecordBackend, type DeliveryDueSpec, type DeliveryListSpec, type DeliveryPruneSpec } from "../drizzle-shared/fencedDeliveryStateMachine"

const DEFAULT_MAX_RETRIES = 16

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/
export interface D1Result { readonly meta?: { readonly changes?: number } }
export interface D1Statement { bind(...values: unknown[]): D1Statement; first<T>(): Promise<T | null>; all?<T>(): Promise<{ readonly results?: readonly T[] }>; run(): Promise<D1Result> }
export interface D1AtomicDatabase { prepare(sql: string): D1Statement; batch(statements: readonly D1Statement[]): Promise<D1Result[]> }

export interface D1AtomicRecordBackendConfig<TKey> {
  readonly database: D1AtomicDatabase
  readonly table: string
  readonly encodeKey: (key: TKey) => string
  /** Tries of one compare-and-swap before the write is refused as contended. Default 16. */
  readonly maxRetries?: number
}

/** D1 JSON record backend using compare-and-swap updates committed by an atomic batch. */
export class D1AtomicRecordBackend<TKey, TRecord> implements AtomicRecordBackend<TKey, TRecord> {
  readonly transactional = false
  private readonly table: string
  private readonly maxRetries: number
  constructor(private readonly config: D1AtomicRecordBackendConfig<TKey>) {
    if (!IDENTIFIER.test(config.table)) throw new Error("Unsafe atomic-record table name")
    this.table = config.table
    this.maxRetries = resolveNumberSetting("D1AtomicRecordBackend maxRetries", { default: DEFAULT_MAX_RETRIES, min: 1, max: 1_000 }, config.maxRetries)
  }
  async read(key: TKey): Promise<TRecord | null> {
    const row = await this.config.database.prepare(`SELECT record FROM ${this.table} WHERE record_key = ?`).bind(this.config.encodeKey(key)).first<{ record: string }>()
    return row ? JSON.parse(row.record) as TRecord : null
  }
  async readMany(keys: readonly TKey[]): Promise<readonly (TRecord | null)[]> {
    const encoded = keys.map((key) => this.config.encodeKey(key))
    const byKey = new Map<string, TRecord>()
    // D1 binds at most 100 parameters per statement.
    for (let start = 0; start < encoded.length; start += 90) {
      const chunk = encoded.slice(start, start + 90)
      const statement = this.config.database.prepare(`SELECT record_key, record FROM ${this.table} WHERE record_key IN (${chunk.map(() => "?").join(", ")})`).bind(...chunk)
      if (typeof statement.all !== "function") throw new Error("This D1 statement cannot list rows")
      const result = await statement.all<{ record_key: string; record: string }>()
      for (const row of result.results ?? []) byKey.set(row.record_key, JSON.parse(row.record) as TRecord)
    }
    return encoded.map((key) => byKey.get(key) ?? null)
  }
  async list(spec: DeliveryListSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]> {
    const where = ["json_extract(record, '$.state') IS NOT NULL"]; const values: unknown[] = []
    if (spec.state !== undefined) { where.push("json_extract(record, '$.state') = ?"); values.push(spec.state) }
    if (spec.scopeId !== undefined) { where.push("json_extract(record, '$.scopeId') = ?"); values.push(spec.scopeId) }
    if (spec.after !== undefined) { where.push("record_key > ?"); values.push(spec.after) }
    values.push(spec.limit)
    const statement = this.config.database.prepare(`SELECT record_key, record FROM ${this.table} WHERE ${where.join(" AND ")} ORDER BY record_key LIMIT ?`).bind(...values)
    if (typeof statement.all !== "function") throw new Error("This D1 statement cannot list rows")
    const result = await statement.all<{ record_key: string; record: string }>()
    return (result.results ?? []).map((row) => ({ key: row.record_key, record: JSON.parse(row.record) as TRecord }))
  }

  /** Due records, oldest first; the predicate and the order spell the partial `<table>_due_idx` (0015), so the read is an index range over the open records. */
  async listDue(spec: DeliveryDueSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]> {
    const statement = this.config.database.prepare(`SELECT record_key, record FROM ${this.table} WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled') AND COALESCE(json_extract(record, '$.nextAttemptAt'), '') <= ? ORDER BY COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key LIMIT ?`).bind(spec.nowIso, spec.limit)
    if (typeof statement.all !== "function") throw new Error("This D1 statement cannot list rows")
    const result = await statement.all<{ record_key: string; record: string }>()
    return (result.results ?? []).map((row) => ({ key: row.record_key, record: JSON.parse(row.record) as TRecord }))
  }

  /**
   * Deletes up to `spec.limit` records in `spec.state` whose `spec.timeField` is older than `spec.ttlMs` by the database
   * clock. SQLite runs the statement alone and re-checks the condition on each row; a concurrent compare-and-swap whose
   * row was pruned finds it missing and retries against the absent record.
   */
  async prune(spec: DeliveryPruneSpec): Promise<number> {
    assertDeliveryPruneSpec(spec)
    const now = (await this.config.database.prepare("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms").first<{ now_ms: number }>())!.now_ms
    const cutoff = deliveryPruneCutoff(new Date(now), spec.ttlMs)
    const expired = `json_extract(record, '$.state') = ? AND json_extract(record, '$.${spec.timeField}') < ? AND ${notHeld(D1_HOLD_TABLES, "any")}`
    const result = await this.config.database.prepare(`DELETE FROM ${this.table} WHERE record_key IN (SELECT record_key FROM ${this.table} WHERE ${expired} LIMIT ?) AND ${expired}`)
      .bind(spec.state, cutoff, spec.limit, spec.state, cutoff).run()
    return result.meta?.changes ?? 0
  }

  async transact<TResult>(key: TKey, transition: Parameters<AtomicRecordBackend<TKey, TRecord>["transact"]>[1]): Promise<TResult> {
    const recordKey = this.config.encodeKey(key)
    for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
      const row = await this.config.database.prepare(`SELECT record, revision, CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms FROM ${this.table} WHERE record_key = ?`).bind(recordKey).first<{ record: string; revision: number; now_ms: number }>()
      const nowMs = row?.now_ms ?? (await this.config.database.prepare("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms").first<{ now_ms: number }>())!.now_ms
      const outcome = await transition(row ? JSON.parse(row.record) as TRecord : null, new Date(nowMs), uuidv7)
      const statement = row
        ? this.config.database.prepare(`UPDATE ${this.table} SET record = ?, revision = revision + 1 WHERE record_key = ? AND revision = ?`).bind(JSON.stringify(outcome.record), recordKey, row.revision)
        : this.config.database.prepare(`INSERT OR IGNORE INTO ${this.table} (record_key, record, revision) VALUES (?, ?, 1)`).bind(recordKey, JSON.stringify(outcome.record))
      const [result] = await this.config.database.batch([statement])
      if ((result?.meta?.changes ?? 0) === 1) return outcome.result as TResult
    }
    throw new Error("D1 atomic-record transition exceeded retry budget")
  }

  /**
   * Commits pre-fenced business statements and the record transition in one rollback-on-error batch. The transition
   * receives `null` for a missing row and must throw. When the batch fails because the record changed after it was read
   * (a concurrent transition), the transition is evaluated again against the new record, so a lost race surfaces as the
   * transition's own error (for example a stale claim) and a harmless concurrent change (a lease renewal) is retried.
   */
  async transactBatch<TResult>(key: TKey, businessStatements: readonly D1Statement[], transition: (current: TRecord | null, backendNow: Date) => { readonly record: TRecord; readonly result: TResult }): Promise<TResult> {
    const recordKey = this.config.encodeKey(key)
    for (let attempt = 0; attempt < (this.config.maxRetries ?? DEFAULT_MAX_RETRIES); attempt += 1) {
      const row = await this.config.database.prepare(`SELECT record, revision, CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms FROM ${this.table} WHERE record_key = ?`).bind(recordKey).first<{ record: string; revision: number; now_ms: number }>()
      const nowMs = row?.now_ms ?? (await this.config.database.prepare("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms").first<{ now_ms: number }>())!.now_ms
      const outcome = transition(row ? JSON.parse(row.record) as TRecord : null, new Date(nowMs))
      if (!row) throw new Error("Atomic-record row does not exist")
      const guard = this.config.database.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE json('framework_atomic_batch_guard_failure') END")
      const update = this.config.database.prepare(`UPDATE ${this.table} SET record = ?, revision = revision + 1 WHERE record_key = ? AND revision = ?`).bind(JSON.stringify(outcome.record), recordKey, row.revision)
      const statements: D1Statement[] = []
      for (const statement of businessStatements) statements.push(statement, guard)
      statements.push(update, guard)
      try {
        await this.config.database.batch(statements)
        return outcome.result
      } catch (error) {
        const current = await this.config.database.prepare(`SELECT revision FROM ${this.table} WHERE record_key = ?`).bind(recordKey).first<{ revision: number }>()
        if (current?.revision !== row.revision) continue
        throw error
      }
    }
    throw new Error("D1 atomic-record batch exceeded retry budget")
  }

  static { explainMissingDomain(this.prototype, "d1") }
}
