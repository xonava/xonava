import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import type { Pool, PoolClient } from "pg"
import { uuidv7 } from "uuidv7"
import { assertDeliveryPruneSpec, deliveryPruneCutoff, type AtomicRecordBackend, type DeliveryDueSpec, type DeliveryListSpec, type DeliveryPruneSpec } from "../drizzle-shared/fencedDeliveryStateMachine"

/** Insert-then-lock rounds tried when a prune removes the row in between. */
const LOCK_ATTEMPTS = 3
const IDENTIFIER = /^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/

export interface PgAtomicRecordBackendConfig<TKey> {
  readonly pool: Pick<Pool, "connect">
  readonly table: string
  readonly encodeKey: (key: TKey) => string
}

/** PostgreSQL JSON record backend using backend time and a locked transaction per transition. */
export class PgAtomicRecordBackend<TKey, TRecord> implements AtomicRecordBackend<TKey, TRecord> {
  readonly transactional = true
  private readonly table: string

  constructor(private readonly config: PgAtomicRecordBackendConfig<TKey>) {
    if (!IDENTIFIER.test(config.table)) throw new Error("Unsafe atomic-record table name")
    this.table = config.table
  }

  async read(key: TKey): Promise<TRecord | null> {
    const client = await this.config.pool.connect()
    try {
      const result = await client.query<{ record: TRecord }>(`SELECT record FROM ${this.table} WHERE record_key = $1`, [this.config.encodeKey(key)])
      return result.rows[0]?.record ?? null
    } finally { client.release() }
  }

  async readMany(keys: readonly TKey[]): Promise<readonly (TRecord | null)[]> {
    if (keys.length === 0) return []
    const encoded = keys.map((key) => this.config.encodeKey(key))
    const client = await this.config.pool.connect()
    try {
      const result = await client.query<{ record_key: string; record: TRecord }>(`SELECT record_key, record FROM ${this.table} WHERE record_key IN (${encoded.map((_, index) => `$${index + 1}`).join(", ")})`, encoded)
      const byKey = new Map(result.rows.map((row) => [row.record_key, row.record]))
      return encoded.map((key) => byKey.get(key) ?? null)
    } finally { client.release() }
  }

  async list(spec: DeliveryListSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]> {
    const where = ["record->>'state' IS NOT NULL"]; const values: unknown[] = []
    const bind = (value: unknown) => { values.push(value); return `$${values.length}::text` }
    if (spec.state !== undefined) where.push(`record->>'state' = ${bind(spec.state)}`)
    if (spec.scopeId !== undefined) where.push(`record->>'scopeId' = ${bind(spec.scopeId)}`)
    if (spec.after !== undefined) where.push(`record_key > ${bind(spec.after)}`)
    values.push(spec.limit)
    const client = await this.config.pool.connect()
    try {
      const result = await client.query<{ record_key: string; record: TRecord }>(`SELECT record_key, record FROM ${this.table} WHERE ${where.join(" AND ")} ORDER BY record_key LIMIT $${values.length}`, values)
      return result.rows.map((row) => ({ key: row.record_key, record: row.record }))
    } finally { client.release() }
  }

  /**
   * Due records, oldest first. The predicate and the order spell the expressions of the partial `<table>_due_idx` (0014), so the read is an
   * index range over the open records only and stops after `limit` rows however large the table is.
   */
  async listDue(spec: DeliveryDueSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]> {
    const client = await this.config.pool.connect()
    try {
      const result = await client.query<{ record_key: string; record: TRecord }>(`SELECT record_key, record FROM ${this.table} WHERE record->>'state' IN ('pending', 'retry_scheduled') AND COALESCE(record->>'nextAttemptAt', '') <= $1::text ORDER BY COALESCE(record->>'nextAttemptAt', ''), record_key LIMIT $2`, [spec.nowIso, spec.limit])
      return result.rows.map((row) => ({ key: row.record_key, record: row.record }))
    } finally { client.release() }
  }

  /** The selection of a prune: the cutoff by the database clock and the predicate ($1 state, $2 cutoff). The prune and its dry-run count both use it. */
  private async pruneSelection(client: PoolClient, spec: DeliveryPruneSpec): Promise<{ cutoff: string; expired: string }> {
    const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now
    // The field is one of two validated literals, inlined so the predicate has the shape of the expression index (0013).
    return { cutoff: deliveryPruneCutoff(now, spec.ttlMs), expired: `record->>'state' = $1::text AND record->>'${spec.timeField}' < $2::text AND ${notHeld(pgHoldTables(this.table.includes(".") ? this.table.slice(0, this.table.lastIndexOf(".")) : undefined), "any")}` }
  }

  /** Dry run: how many records `prune` would select now, at most `cap`; reads only, takes no lock. */
  async countPrunable(spec: DeliveryPruneSpec, cap: number): Promise<number> {
    assertDeliveryPruneSpec(spec)
    const client = await this.config.pool.connect()
    try {
      const { cutoff, expired } = await this.pruneSelection(client, spec)
      return Number((await client.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${this.table} WHERE ${expired} LIMIT $3) AS selected`, [spec.state, cutoff, cap])).rows[0]?.n)
    } finally { client.release() }
  }

  /**
   * Deletes up to `spec.limit` records in `spec.state` whose `spec.timeField` is older than `spec.ttlMs` by the database
   * clock. ARRAY(...) runs the SKIP LOCKED subquery once, so its LIMIT bounds the delete; the condition is re-checked on
   * each deleted row, so a record changed by a concurrent transition is kept.
   */
  async prune(spec: DeliveryPruneSpec): Promise<number> {
    assertDeliveryPruneSpec(spec)
    const client = await this.config.pool.connect()
    try {
      const { cutoff, expired } = await this.pruneSelection(client, spec)
      const result = await client.query(`DELETE FROM ${this.table} WHERE record_key = ANY(ARRAY(SELECT record_key FROM ${this.table} WHERE ${expired} LIMIT $3 FOR UPDATE SKIP LOCKED)) AND ${expired}`, [spec.state, cutoff, spec.limit])
      return result.rowCount ?? 0
    } finally { client.release() }
  }

  async transact<TResult>(key: TKey, transition: Parameters<AtomicRecordBackend<TKey, TRecord>["transact"]>[1]): Promise<TResult> {
    const client: PoolClient = await this.config.pool.connect()
    const recordKey = this.config.encodeKey(key)
    try {
      await client.query("BEGIN")
      // Lock the row and read the clock in one statement. The row is locked inside a CTE (a locking CTE is always materialized), so
      // `clock_timestamp()` is evaluated after the lock is held, as it was when the clock was a statement of its own: a transition
      // that waited on another transaction sees a time no earlier than that transaction's commit. The placeholder row is inserted
      // only when the lock found none (the first transition of a key); a prune can delete the row between the insert and the
      // lock, so the pair is retried until the lock holds a row: the transition never runs against a row that is gone.
      let current: { record: TRecord | null; now: Date } | undefined
      for (let attempt = 0; current === undefined; attempt++) {
        current = (await client.query<{ record: TRecord | null; now: Date }>(`WITH locked AS (SELECT record FROM ${this.table} WHERE record_key = $1 FOR UPDATE) SELECT record, clock_timestamp() AS now FROM locked`, [recordKey])).rows[0]
        if (current !== undefined) break
        if (attempt === LOCK_ATTEMPTS) throw new Error("Atomic-record row could not be locked")
        await client.query(`INSERT INTO ${this.table} (record_key, record, revision) VALUES ($1, 'null'::jsonb, 0) ON CONFLICT DO NOTHING`, [recordKey])
      }
      const outcome = await transition(current.record ?? null, current.now, uuidv7, client)
      const updated = await client.query(`UPDATE ${this.table} SET record = $2::jsonb, revision = revision + 1 WHERE record_key = $1`, [recordKey, JSON.stringify(outcome.record)])
      if (updated.rowCount !== 1) throw new Error("Atomic-record row vanished while locked")
      await client.query("COMMIT")
      return outcome.result as TResult
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally { client.release() }
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}
