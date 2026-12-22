import { sql, type AnyColumn } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { AuditKeyring } from "@xonava/core/events"
import { createDrizzleAuditChain, isChainConflict, type DrizzleAuditChain } from "../drizzle-shared/auditChain"
import type { DrizzleAuditChainDialect } from "../drizzle-shared/auditChainStore"
import { getMySqlAffectedRows } from "./mysqlUtils"

/** MySQL: one transaction for each atomic step, the UTC database clock for expiry (the session runs in UTC, as for every MySQL store), `INSERT IGNORE` for markers. */
export function mySqlAuditChainDialect(db: { transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> }): DrizzleAuditChainDialect {
  return {
    db,
    async atomic(build) { return (await db.transaction(async (tx) => { const results: unknown[] = []; for (const query of build(tx)) results.push(await (query as PromiseLike<unknown>)); return results })) as unknown[] },
    affectedRows: getMySqlAffectedRows,
    isUniqueViolation: (error) => isChainConflict(error, "mysql"),
    expired: (column: AnyColumn, olderThanMs) => sql`${column} < TIMESTAMPADD(MICROSECOND, ${-olderThanMs} * 1000, UTC_TIMESTAMP(3))`,
    insertMarker: (tx, table, values) => (tx as { insert: (t: unknown) => { ignore: () => { values: (v: unknown) => unknown } } }).insert(table).ignore().values(values),
  }
}

/** The tamper-evident audit chain of a MySQL audit table (docs/spec/audit-chain.md). `db` must be a Drizzle database (not a transaction). */
export function createDrizzleMySqlAuditChain(args: { readonly db: unknown; readonly table: AnyMySqlTable; readonly markers: AnyMySqlTable; readonly keyring: AuditKeyring }): DrizzleAuditChain {
  return createDrizzleAuditChain({ dialect: mySqlAuditChainDialect(args.db as never), table: args.table, markers: args.markers, keyring: args.keyring })
}
export type { DrizzleAuditChain }
