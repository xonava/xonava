import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sealedOutboxColumns } from "../drizzle-shared/outboxSeal"
import type { OutboxSealer } from "@xonava/core/events"
import { auditNotHeld, D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import { uuidv7 } from "uuidv7"
import { assertOutboxScope, type OutboxRecord, type OutboxSink, type OutboxSinkFactory, type OutboxTableRetentionPort } from "@xonava/core/events"
import { OutboxTableRetention, type OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { DrizzleSessionLike } from "./drizzleRepository"
import type { AnyColumn } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { and, eq, or, sql } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { PLATFORM_IDEMPOTENCY_SCOPE } from "./drizzlePersistenceProvider"
import { d1Sessions } from "./d1Sessions"
import { assertOutboxFingerprintMatches, assertOutboxProtectedFields, fingerprintOutboxRecord, outboxProvenanceColumn } from "../drizzle-shared/outbox"
import { d1ColumnCutoff, getAffectedRows } from "./d1Utils"
import { validateD1AtomicOutboxColumns, type D1OutboxColumns } from "./d1OutboxSchema"

type OutboxColumns = D1OutboxColumns & { idempotencyScope: AnyColumn; idempotencyKey: AnyColumn }

function isRow(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function scopeAndKey(columns: OutboxColumns, record: OutboxRecord) {
  return and(
    eq(columns.idempotencyScope, record.scopeId),
    eq(columns.idempotencyKey, record.idempotencyKey),
  )
}

export class DrizzleOutboxSink implements OutboxSink {
  constructor(
    private readonly db: DrizzleSessionLike,
    private readonly table: AnySQLiteTable,
    private readonly mapRecord: (record: OutboxRecord) => Record<string, unknown>,
    private readonly sealer?: OutboxSealer,
  ) {}

  private async prepare(record: OutboxRecord) {
    assertOutboxScope(record)
    const columns = this.table as OutboxColumns
    validateD1AtomicOutboxColumns(this.table)
    const fingerprint = await fingerprintOutboxRecord(record)
    const mapped = this.mapRecord(record)
    const id = record.id ?? uuidv7()
    const scope = record.scopeId
    assertOutboxProtectedFields(mapped, {
      id,
      tenantId: record.tenantId,
      idempotencyScope: scope,
      idempotencyKey: record.idempotencyKey,
      eventFingerprint: fingerprint,
    })
    const values = {
      ...mapped,
      id,
      ...(columns.tenantId ? { tenantId: record.tenantId } : {}),
      idempotencyScope: scope,
      idempotencyKey: record.idempotencyKey,
      eventFingerprint: fingerprint,
      ...outboxProvenanceColumn(columns, record),
      ...(await sealedOutboxColumns(this.sealer, this.table, { ...record, id })),
    }
    return { columns, values, fingerprint }
  }

  async append(record: OutboxRecord): Promise<void> {
    const { columns, values, fingerprint } = await this.prepare(record)
    const insertion = this.db.insert(this.table).values(values)
    if (typeof (insertion as { onConflictDoNothing?: unknown }).onConflictDoNothing !== "function") {
      throw new ConfigurationError("D1 outbox requires Drizzle onConflictDoNothing support")
    }
    const result = await (insertion as {
      onConflictDoNothing: (config: { target: AnyColumn[] }) => Promise<unknown>
    }).onConflictDoNothing({ target: [columns.idempotencyScope, columns.idempotencyKey] })
    if (getAffectedRows(result) === 0) {
      const conflictRows = await this.db
        .select()
        .from(this.table)
        .where(scopeAndKey(columns, record))
        .limit(1)
      const conflict = conflictRows[0]
      if (!isRow(conflict)) throw new Error("Outbox conflict row disappeared")
      await assertOutboxFingerprintMatches(conflict.eventFingerprint, fingerprint, record)
    }
  }

  /**
   * Multi-row INSERT ... ON CONFLICT DO NOTHING RETURNING, chunked under D1's bound-parameter limit, then one SELECT for the
   * rows the insert skipped; each skipped record gets the fingerprint check `append` applies, in batch order.
   */
  async appendMany(records: readonly OutboxRecord[]): Promise<void> {
    if (records.length === 0) return
    const prepared: Awaited<ReturnType<DrizzleOutboxSink["prepare"]>>[] = []
    for (const record of records) prepared.push(await this.prepare(record))
    const { columns } = prepared[0]!
    const perStatement = Math.max(1, Math.floor(D1_MAX_BOUND_PARAMETERS / Math.max(...prepared.map((entry) => Object.keys(entry.values).length))))
    // A record the insert skipped is one whose (scope, key) the table, or an earlier record of this batch, already holds.
    const inserted = new Map<unknown, number>()
    for (let offset = 0; offset < prepared.length; offset += perStatement) {
      const insertion = this.db.insert(this.table).values(prepared.slice(offset, offset + perStatement).map((entry) => entry.values))
      if (typeof (insertion as { onConflictDoNothing?: unknown }).onConflictDoNothing !== "function") {
        throw new ConfigurationError("D1 outbox requires Drizzle onConflictDoNothing support")
      }
      const returned = await (insertion as {
        onConflictDoNothing: (config: { target: AnyColumn[] }) => { returning: (columns: unknown) => Promise<Record<string, unknown>[]> }
      }).onConflictDoNothing({ target: [columns.idempotencyScope, columns.idempotencyKey] }).returning({ id: (columns as unknown as { id: AnyColumn }).id })
      for (const row of returned) inserted.set(row.id, (inserted.get(row.id) ?? 0) + 1)
    }
    const skipped = records.map((record, index) => ({ record, id: prepared[index]!.values.id, fingerprint: prepared[index]!.fingerprint })).filter(({ id }) => {
      const remaining = inserted.get(id) ?? 0
      if (remaining === 0) return true
      inserted.set(id, remaining - 1)
      return false
    })
    for (let offset = 0; offset < skipped.length; offset += D1_MAX_BOUND_PARAMETERS >> 1) {
      const chunk = skipped.slice(offset, offset + (D1_MAX_BOUND_PARAMETERS >> 1))
      const rows = await this.db.select().from(this.table).where(or(...chunk.map(({ record }) => scopeAndKey(columns, record)))).limit(chunk.length)
      const existingByKey = new Map<string, Record<string, unknown>>()
      for (const row of rows) if (isRow(row)) existingByKey.set(batchKey(row.idempotencyScope, row.idempotencyKey), row)
      for (const { record, fingerprint } of chunk) {
        const existing = existingByKey.get(batchKey(record.scopeId, record.idempotencyKey))
        if (!existing) throw new Error("Outbox conflict row disappeared")
        await assertOutboxFingerprintMatches(existing.eventFingerprint, fingerprint, record)
      }
    }
  }

  static { explainMissingDomain(this.prototype, "d1") }
}

/** D1 allows 100 bound parameters per statement; stay a little under it. */
const D1_MAX_BOUND_PARAMETERS = 90
const batchKey = (scope: unknown, key: unknown): string => JSON.stringify([scope ?? null, key])

export function createDrizzleOutboxSinkFactory(
  table: AnySQLiteTable,
  mapRecord: (record: OutboxRecord) => Record<string, unknown>,
  /** Seals each row (opt-in; docs/spec/audit-chain.md, "Outbox rows"). */
  sealer?: OutboxSealer,
): OutboxSinkFactory {
  return {
    create(persistence: PersistenceProvider) {
      const session = d1Sessions.resolve(persistence)
      return new DrizzleOutboxSink(session, table, mapRecord, sealer)
    },
  }
}

const D1_OUTBOX_RETENTION_DIALECT = {
  maxIdsPerDelete: 90, label: "D1",
  olderThan: (column: AnyColumn, olderThanMs: number) => sql`${column} < ${d1ColumnCutoff(column, olderThanMs, "D1 outbox table retention requires a text, integer or timestamp createdAt column")}`,
  unheld: (table: unknown) => auditNotHeld(table, D1_HOLD_TABLES),
  affectedRows: getAffectedRows,
}

/** Deletes delivered rows of the transactional outbox table a {@link DrizzleOutboxSink} writes; see OutboxTableRetention. */
export function createDrizzleD1OutboxTableRetention(db: DrizzleSessionLike, table: AnySQLiteTable, options: OutboxTableRetentionOptions): OutboxTableRetentionPort {
  return explainMissingDomain(new OutboxTableRetention(db as never, table, D1_OUTBOX_RETENTION_DIALECT, options), "d1")
}
export type { OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
