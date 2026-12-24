import { getTableConfig } from "drizzle-orm/pg-core"
import { sql, type AnyColumn } from "drizzle-orm"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import type { AuditKeyring } from "@xonava/core/events"
import { createDrizzleAuditChain, isChainConflict, type DrizzleAuditChain } from "../drizzle-shared/auditChain"
import type { DrizzleAuditChainDialect } from "../drizzle-shared/auditChainStore"
import { getAffectedRows } from "./pgUtils"

/** PostgreSQL: one transaction for each atomic step, the database clock for expiry, `ON CONFLICT DO NOTHING` for markers. */
export function pgAuditChainDialect(db: { transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }): DrizzleAuditChainDialect {
  return {
    db,
    async atomic(build) { return (await db.transaction(async (tx) => { const results: unknown[] = []; for (const query of build(tx)) results.push(await (query as PromiseLike<unknown>)); return results })) as unknown[] },
    affectedRows: getAffectedRows,
    isUniqueViolation: (error) => isChainConflict(error, "postgresql"),
    expired: (column: AnyColumn, olderThanMs) => sql`${column} < now() - (${olderThanMs} * interval '1 millisecond')`,
    insertMarker: (tx, table, values, where) => {
      const insert = (tx as { insert: (t: unknown) => { values: (v: unknown) => { onConflictDoNothing: () => unknown }; select: (q: unknown) => { onConflictDoNothing: () => unknown } } }).insert(table)
      return (where === undefined ? insert.values(values) : insert.select(sql`select ${values.scope}, ${values.throughSeq}, ${values.throughMac}, ${values.at}, ${values.kid}, ${values.mac} where ${where}`)).onConflictDoNothing()
    },
    holdTables: (table) => pgHoldTables(getTableConfig(table as never).schema),
  }
}

/**
 * The tamper-evident audit chain of a PostgreSQL audit table (docs/spec/audit-chain.md). `db` must be a Drizzle database (not a transaction),
 * `table` the framework `auditRecords` table and `markers` the `auditChainMarkers` table.
 */
export function createDrizzlePgAuditChain(args: { readonly db: unknown; readonly table: AnyPgTable; readonly markers: AnyPgTable; readonly keyring: AuditKeyring }): DrizzleAuditChain {
  return createDrizzleAuditChain({ dialect: pgAuditChainDialect(args.db as never), table: args.table, markers: args.markers, keyring: args.keyring })
}
export type { DrizzleAuditChain }
