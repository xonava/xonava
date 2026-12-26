import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sealedOutboxColumns } from "../drizzle-shared/outboxSeal"
import type { OutboxSealer } from "@xonava/core/events"
import { getTableConfig } from "drizzle-orm/pg-core"
import { auditNotHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { assertOutboxScope, type OutboxRecord, type OutboxSink, type OutboxSinkFactory, type OutboxTableRetentionPort } from "@xonava/core/events"
import { OutboxTableRetention, type OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
import { getAffectedRows } from "./pgUtils"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { DrizzleSessionLike } from "./drizzleRepository"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import { getTableColumns, sql, type AnyColumn } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { pgSessions } from "./pgSessions"
import { assertOutboxFingerprintMatches, assertOutboxProtectedFields, fingerprintOutboxRecord, outboxProvenanceColumn } from "../drizzle-shared/outbox"
export type OutboxFingerprintRecord = Pick<OutboxRecord, "type" | "version" | "scopeId" | "aggregateType" | "aggregateId" | "payload">
export { fingerprintOutboxRecord as computeOutboxFingerprint }

export class DrizzleOutboxSink implements OutboxSink {
  constructor(
    private readonly db: DrizzleSessionLike,
    private readonly table: AnyPgTable,
    private readonly mapRecord: (record: OutboxRecord) => Record<string, unknown>,
    private readonly sealer?: OutboxSealer,
  ) {}

  private async prepare(record: OutboxRecord) {
    assertOutboxScope(record)
    const mapped = this.mapRecord(record)
    const fingerprint = await fingerprintOutboxRecord(record)
    const columns = getTableColumns(this.table) as Record<string, AnyColumn>
    // Prefer the explicit scope column: unlike nullable tenantId, it can
    // represent platform events in the same uniqueness constraint.
    const scopeColumn = columns.idempotencyScope ?? columns.tenantId
    if (!scopeColumn || !columns.idempotencyKey) {
      throw new ConfigurationError("PostgreSQL outbox requires tenantId or idempotencyScope and idempotencyKey columns")
    }
    if (!columns.idempotencyScope && record.tenantId == null) {
      throw new ConfigurationError("PostgreSQL platform outbox events require an idempotencyScope column")
    }

    const derivedScope = record.scopeId
    assertOutboxProtectedFields(mapped, {
      id: record.id,
      tenantId: record.tenantId,
      idempotencyScope: derivedScope,
      idempotencyKey: record.idempotencyKey,
      eventFingerprint: fingerprint,
    })
    const values = {
      ...mapped,
      // The framework owns the durable event identity; mappers cannot replace it.
      id: record.id,
      ...(columns.tenantId ? { tenantId: record.tenantId } : {}),
      ...(columns.idempotencyScope ? { idempotencyScope: derivedScope } : {}),
      idempotencyKey: record.idempotencyKey,
      eventFingerprint: fingerprint,
      ...outboxProvenanceColumn(columns, record),
      ...(await sealedOutboxColumns(this.sealer, this.table, record)),
    }
    const scopeValue = columns.idempotencyScope ? derivedScope : record.tenantId ?? null
    return { values, fingerprint, columns, scopeColumn, keyColumn: columns.idempotencyKey, scopeValue, scopeProperty: columns.idempotencyScope ? "idempotencyScope" : "tenantId" }
  }

  async append(record: OutboxRecord): Promise<void> {
    const { values, fingerprint, scopeColumn, keyColumn, scopeValue } = await this.prepare(record)
    const insertion = this.db.insert(this.table).values(values)
    if (typeof insertion.onConflictDoNothing !== "function") {
      throw new ConfigurationError("PostgreSQL outbox requires Drizzle onConflictDoNothing support")
    }
    const insertResult = await insertion.onConflictDoNothing({ target: [scopeColumn, keyColumn] })
    if (typeof insertResult === "object" && insertResult !== null && "rowCount" in insertResult && (insertResult as { rowCount?: unknown }).rowCount !== 0) return

    const [existing] = await this.db
      .select()
      .from(this.table)
      .where(sql`${scopeColumn} IS NOT DISTINCT FROM ${scopeValue} AND ${keyColumn} = ${record.idempotencyKey}`)
      .limit(1)
    const existingRow = existing as Record<string, unknown> | undefined
    const existingFingerprint = existingRow?.eventFingerprint ?? existingRow?.event_fingerprint
    await assertOutboxFingerprintMatches(existingFingerprint, fingerprint, record)
  }

  /**
   * One multi-row INSERT ... ON CONFLICT DO NOTHING RETURNING for the whole batch, then one SELECT for the rows the insert
   * skipped (a replay, or a repeat inside the batch), so a batch costs at most two statements however many records it holds.
   * Every skipped record is held to the same fingerprint check `append` applies, in batch order.
   */
  async appendMany(records: readonly OutboxRecord[]): Promise<void> {
    if (records.length === 0) return
    const prepared = []
    for (const record of records) prepared.push(await this.prepare(record))
    const { columns, scopeColumn, keyColumn, scopeProperty } = prepared[0]!
    const insertion = this.db.insert(this.table).values(prepared.map((entry) => entry.values))
    if (typeof insertion.onConflictDoNothing !== "function") {
      throw new ConfigurationError("PostgreSQL outbox requires Drizzle onConflictDoNothing support")
    }
    const returned = await insertion.onConflictDoNothing({ target: [scopeColumn, keyColumn] }).returning<{ id: unknown }>({ id: columns.id })
    // A record the insert skipped is one whose (scope, key) the table, or an earlier record of this batch, already holds.
    const inserted = new Map<unknown, number>()
    for (const row of returned) inserted.set(row.id, (inserted.get(row.id) ?? 0) + 1)
    const skipped = prepared.map((entry, index) => ({ entry, record: records[index]! })).filter(({ record }) => {
      const remaining = inserted.get(record.id) ?? 0
      if (remaining === 0) return true
      inserted.set(record.id, remaining - 1)
      return false
    })
    if (skipped.length === 0) return
    const conditions = skipped.map(({ entry, record }) => sql`(${scopeColumn} IS NOT DISTINCT FROM ${entry.scopeValue} AND ${keyColumn} = ${record.idempotencyKey})`)
    const rows = (await this.db.select().from(this.table).where(sql.join(conditions, sql` OR `)).limit(skipped.length)) as Record<string, unknown>[]
    const existingByKey = new Map<string, Record<string, unknown>>()
    for (const row of rows) existingByKey.set(batchKey(row[scopeProperty], row.idempotencyKey), row)
    for (const { entry, record } of skipped) {
      const existing = existingByKey.get(batchKey(entry.scopeValue, record.idempotencyKey))
      await assertOutboxFingerprintMatches(existing?.eventFingerprint ?? existing?.event_fingerprint, entry.fingerprint, record)
    }
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}

const batchKey = (scope: unknown, key: unknown): string => JSON.stringify([scope ?? null, key])

export function createDrizzleOutboxSinkFactory(
  table: AnyPgTable,
  mapRecord: (record: OutboxRecord) => Record<string, unknown>,
  /** Seals each row (opt-in; docs/spec/audit-chain.md, "Outbox rows"). */
  sealer?: OutboxSealer,
): OutboxSinkFactory {
  return {
    create(persistence: PersistenceProvider) {
      const session = pgSessions.resolve(persistence)
      return new DrizzleOutboxSink(session, table, mapRecord, sealer)
    },
  }
}

/** Deletes delivered rows of the transactional outbox table a {@link DrizzleOutboxSink} writes; see OutboxTableRetention. */
export function createDrizzlePgOutboxTableRetention(db: DrizzleSessionLike, table: AnyPgTable, options: OutboxTableRetentionOptions): OutboxTableRetentionPort {
  return explainMissingDomain(new OutboxTableRetention(db as never, table, PG_OUTBOX_RETENTION_DIALECT, options), "postgres")
}

const PG_OUTBOX_RETENTION_DIALECT = {
  label: "PostgreSQL",
  olderThan: (column: AnyColumn, olderThanMs: number) => sql`${column} < now() - (${olderThanMs} * interval '1 millisecond')`,
  unheld: (table: unknown) => auditNotHeld(table, pgHoldTables(getTableConfig(table as never).schema)),
  affectedRows: getAffectedRows,
  // timestamptz keeps microseconds, which a JavaScript Date drops: the resume point travels as text and is cast back in SQL.
  exactTime: {
    read: (column: AnyColumn) => sql<string>`${column}::text`,
    param: (column: AnyColumn, text: string) => sql`${text}::${sql.raw(column.getSQLType())}`,
  },
}
export type { OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
