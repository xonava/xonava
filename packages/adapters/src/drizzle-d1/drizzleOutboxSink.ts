import { uuidv7 } from "uuidv7"
import { assertOutboxScope, type OutboxRecord, type OutboxSink, type OutboxSinkFactory, type OutboxTableRetentionPort } from "@xonava/core/events"
import { OutboxTableRetention, type OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { DrizzleSessionLike } from "./drizzleRepository"
import type { AnyColumn } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { and, eq, sql } from "drizzle-orm"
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
  ) {}

  async append(record: OutboxRecord): Promise<void> {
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
    const insertion = this.db.insert(this.table).values({
      ...mapped,
      id,
      ...(columns.tenantId ? { tenantId: record.tenantId } : {}),
      idempotencyScope: scope,
      idempotencyKey: record.idempotencyKey,
      eventFingerprint: fingerprint,
      ...outboxProvenanceColumn(columns, record),
    })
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
}

export function createDrizzleOutboxSinkFactory(
  table: AnySQLiteTable,
  mapRecord: (record: OutboxRecord) => Record<string, unknown>,
): OutboxSinkFactory {
  return {
    create(persistence: PersistenceProvider) {
      const session = d1Sessions.resolve(persistence)
      return new DrizzleOutboxSink(session, table, mapRecord)
    },
  }
}

const D1_OUTBOX_RETENTION_DIALECT = {
  label: "D1",
  olderThan: (column: AnyColumn, olderThanMs: number) => sql`${column} < ${d1ColumnCutoff(column, olderThanMs, "D1 outbox table retention requires a text, integer or timestamp createdAt column")}`,
  affectedRows: getAffectedRows,
}

/** Deletes delivered rows of the transactional outbox table a {@link DrizzleOutboxSink} writes; see OutboxTableRetention. */
export function createDrizzleD1OutboxTableRetention(db: DrizzleSessionLike, table: AnySQLiteTable, options: OutboxTableRetentionOptions): OutboxTableRetentionPort {
  return new OutboxTableRetention(db as never, table, D1_OUTBOX_RETENTION_DIALECT, options)
}
export type { OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
