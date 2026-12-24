import { and, asc, eq, getTableColumns, isNull, type AnyColumn, type Table } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { activateOutboxSealing, createOutboxSealVerifier, OUTBOX_ACTIVATION_SCOPE, type AuditKeyring, type AuditPruneMarker, type OutboxDeliveryAdoption, type OutboxRecord, type OutboxSeal, type OutboxSealer, type OutboxSealFacts, type OutboxSealVerifier } from "@xonava/core/events"
import type { DrizzleAuditChainDialect } from "./auditChainStore"

/** The columns a sealed outbox table needs; a seal is over the values they hold. */
const SEALED_COLUMNS = ["id", "eventType", "eventVersion", "idempotencyScope", "occurredAt", "payload", "seal", "sealKid"] as const

function columnsOf(table: unknown): Record<string, AnyColumn> {
  return getTableColumns(table as Table) as Record<string, AnyColumn>
}

function sealedColumnsOf(table: unknown): Record<string, AnyColumn> {
  const columns = columnsOf(table)
  const missing = SEALED_COLUMNS.filter((name) => columns[name] === undefined)
  if (missing.length > 0) throw new ConfigurationError(`The outbox table has no ${missing.join(", ")} column, so its rows cannot be sealed. Fix: apply the audit coverage migration (0023 on PostgreSQL, 0025 on MySQL, 0024 on D1) and use the framework schema table.`)
  return columns
}

/**
 * The seal columns of one row, or none without a sealer. A durable record's provenance is part of the seal, so it must be stored:
 * in `provenance`, or in `sealedProvenance` on a table without that column (the MySQL framework table).
 */
export async function sealedOutboxColumns(sealer: OutboxSealer | undefined, table: unknown, record: OutboxRecord): Promise<Record<string, unknown>> {
  if (sealer === undefined) return {}
  const columns = sealedColumnsOf(table)
  const seal = await sealer.seal(record)
  const provenance = record.provenance ?? null
  if (provenance !== null && columns.provenance === undefined && columns.sealedProvenance === undefined) throw new ConfigurationError("The outbox table stores no provenance, so a relay could not rebuild what the seal covers. Fix: add a provenance column, or apply migration 0025 and use the framework table.")
  return { seal: seal.mac, sealKid: seal.kid, ...(columns.provenance === undefined && columns.sealedProvenance !== undefined ? { sealedProvenance: provenance } : {}) }
}

const json = (value: unknown): unknown => (typeof value === "string" ? (JSON.parse(value) as unknown) : value ?? null)
/** A payload column that holds JSON text (a text column) is parsed; a JSON column arrives parsed. */
const document = (table: unknown, name: string, value: unknown): unknown => (columnsOf(table)[name]?.dataType === "string" ? json(value) : value ?? null)

/** What the seal of a stored row covers. */
export function outboxRowFacts(table: unknown, row: Record<string, unknown>): OutboxSealFacts {
  const occurredAt = row.occurredAt instanceof Date ? row.occurredAt : new Date(Number(row.occurredAt))
  const provenance = columnsOf(table).provenance !== undefined ? "provenance" : "sealedProvenance"
  return {
    messageId: String(row.id), eventType: String(row.eventType), payloadVersion: Number(row.eventVersion), scopeId: String(row.idempotencyScope),
    occurredAt: occurredAt.toISOString(), provenance: document(table, provenance, row[provenance]), payload: document(table, "payload", row.payload),
  }
}

/** A stored row whose table keeps no provenance for it: a MySQL framework row written before it was sealed. */
export function outboxRowLacksProvenance(table: unknown, row: Record<string, unknown>): boolean {
  return columnsOf(table).provenance === undefined && (row.sealedProvenance ?? null) === null
}

/** The seal a relay puts on the envelope it rebuilds from `row`: `{ ...(outboxRowSeal(row) ?? {}) }` is absent on an unsealed row. */
export function outboxRowSeal(row: Record<string, unknown>): { readonly seal: OutboxSeal } | undefined {
  return typeof row.seal === "string" && typeof row.sealKid === "string" ? { seal: { mac: row.seal, kid: row.sealKid } } : undefined
}

/** The sealed outbox of one table: verification for the delivery runner, and the one-time activation. */
export interface DrizzleOutboxSealing {
  /** Pass to `deliverOutboxMessage({ seals })`. */
  readonly verifier: OutboxSealVerifier
  /** Seals the unsealed rows and, with `delivery`, the unpublished deliveries, then writes the signed activation record. */
  activate(options?: { readonly delivery?: OutboxDeliveryAdoption; readonly pageSize?: number }): Promise<{ readonly rows: number; readonly deliveries: number; readonly at: number }>
}

export function createDrizzleOutboxSealing(args: { readonly dialect: DrizzleAuditChainDialect; readonly table: Table; readonly markers: Table; readonly keyring: AuditKeyring; readonly required?: boolean }): DrizzleOutboxSealing {
  const { dialect, table, markers, keyring } = args
  const db = dialect.db
  const m = columnsOf(markers)
  const activation = async (): Promise<AuditPruneMarker | undefined> => {
    const rows = (await db.select().from(markers).where(eq(m.scope!, OUTBOX_ACTIVATION_SCOPE)).limit(1)) as Record<string, unknown>[]
    const row = rows[0]
    return row === undefined ? undefined : { scope: String(row.scope), throughSeq: Number(row.throughSeq), throughMac: String(row.throughMac), at: Number(row.at), kid: String(row.kid), mac: String(row.mac) }
  }
  const adoptRows = async (sealer: OutboxSealer, limit: number): Promise<number> => {
    const t = sealedColumnsOf(table)
    const rows = (await db.select().from(table).where(isNull(t.seal!)).orderBy(asc(t.id!)).limit(limit)) as Record<string, unknown>[]
    if (rows.length === 0) return 0
    const seals = await Promise.all(rows.map(async (row) => ({ row, seal: await sealer.sealFacts(outboxRowFacts(table, row), { withoutProvenance: outboxRowLacksProvenance(table, row) }) })))
    const results = await dialect.atomic((tx) => seals.map(({ row, seal }) => tx.update(table).set({ seal: seal.mac, sealKid: seal.kid }).where(and(eq(t.id!, row.id), isNull(t.seal!)))))
    const written = results.reduce<number>((total, result) => total + dialect.affectedRows(result), 0)
    if (written === 0) throw new ConfigurationError("Outbox activation made no progress: rows could not be sealed. Fix: check that the outbox table accepts updates and that no process writes unsealed rows.")
    return written
  }
  return Object.freeze({
    verifier: createOutboxSealVerifier({ keyring, activation, ...(args.required === undefined ? {} : { required: args.required }) }),
    activate: (options?: { readonly delivery?: OutboxDeliveryAdoption; readonly pageSize?: number }) => activateOutboxSealing({
      activation,
      async writeActivation(marker) { await dialect.atomic((tx) => [dialect.insertMarker(tx, markers, { scope: marker.scope, throughSeq: marker.throughSeq, throughMac: marker.throughMac, at: marker.at, kid: marker.kid, mac: marker.mac })]) },
      adoptRows,
    }, keyring, options ?? {}),
  })
}
