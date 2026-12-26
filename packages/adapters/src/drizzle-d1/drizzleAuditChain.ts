import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { createDrizzleOutboxSealing, outboxRowSeal, type DrizzleOutboxSealing } from "../drizzle-shared/outboxSeal"
import { sql, type AnyColumn } from "drizzle-orm"
import { D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import type { AuditKeyring } from "@xonava/core/events"
import { createDrizzleAuditChain, isChainConflict, type DrizzleAuditChain } from "../drizzle-shared/auditChain"
import type { DrizzleAuditChainDialect } from "../drizzle-shared/auditChainStore"
import { d1ColumnCutoff, getAffectedRows } from "./d1Utils"

/** D1: one batch for each atomic step (D1 has no interactive transaction), the epoch cutoff of `createdAt`, `INSERT OR IGNORE` for markers. */
export function d1AuditChainDialect(db: { batch: (queries: never) => Promise<unknown[]> }): DrizzleAuditChainDialect {
  return {
    db,
    async atomic(build) { return db.batch(build(db) as never) },
    affectedRows: getAffectedRows,
    isUniqueViolation: (error) => isChainConflict(error, "d1"),
    expired: (column: AnyColumn, olderThanMs) => sql`${column} < ${d1ColumnCutoff(column, olderThanMs, "D1 audit chain requires a text, integer or timestamp createdAt column")}`,
    insertMarker: (tx, table, values, where) => {
      const insert = (tx as { insert: (t: unknown) => { values: (v: unknown) => { onConflictDoNothing: () => unknown }; select: (q: unknown) => { onConflictDoNothing: () => unknown } } }).insert(table)
      return (where === undefined ? insert.values(values) : insert.select(sql`select ${values.scope}, ${values.throughSeq}, ${values.throughMac}, ${values.at}, ${values.kid}, ${values.mac} where ${where}`)).onConflictDoNothing()
    },
    holdTables: () => D1_HOLD_TABLES,
  }
}

/** The tamper-evident audit chain of a D1 audit table (docs/spec/audit-chain.md). `db` must be a Drizzle D1 database. */
export function createDrizzleD1AuditChain(args: { readonly db: unknown; readonly table: AnySQLiteTable; readonly markers: AnySQLiteTable; readonly keyring: AuditKeyring }): DrizzleAuditChain {
  return explainMissingDomain(createDrizzleAuditChain({ dialect: d1AuditChainDialect(args.db as never), table: args.table, markers: args.markers, keyring: args.keyring }), "d1")
}
export type { DrizzleAuditChain }

/** The sealed outbox of a D1 outbox table (docs/spec/audit-chain.md, "Outbox rows"). The activation record lives in `markers`. */
export function createDrizzleD1OutboxSealing(args: { readonly db: unknown; readonly table: AnySQLiteTable; readonly markers: AnySQLiteTable; readonly keyring: AuditKeyring; readonly required?: boolean }): DrizzleOutboxSealing {
  return explainMissingDomain(createDrizzleOutboxSealing({ ...args, dialect: d1AuditChainDialect(args.db as never) }), "d1")
}
export { outboxRowSeal, type DrizzleOutboxSealing }
