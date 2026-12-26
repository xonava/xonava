import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { createDrizzleOutboxSealing, outboxRowSeal, type DrizzleOutboxSealing } from "../drizzle-shared/outboxSeal"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { sql, type AnyColumn } from "drizzle-orm"
import { mysqlHoldTables } from "../drizzle-shared/holdGuard"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { AuditKeyring } from "@xonava/core/events"
import { lockedChainStep } from "../drizzle-shared/auditInline"
import { mySqlAuditInlineDialect } from "./mysqlAuditInline"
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
    insertMarker: (tx, table, values, where) => {
      const insert = (tx as { insert: (t: unknown) => { ignore: () => { values: (v: unknown) => unknown; select: (q: unknown) => unknown } } }).insert(table).ignore()
      return where === undefined ? insert.values(values) : insert.select(sql`select ${values.scope}, ${values.throughSeq}, ${values.throughMac}, ${values.at}, ${values.kid}, ${values.mac} from dual where ${where}`)
    },
    holdTables: (table) => mysqlHoldTables(getTableConfig(table as never).schema),
  }
}

/** The tamper-evident audit chain of a MySQL audit table (docs/spec/audit-chain.md). `db` must be a Drizzle database (not a transaction). Pass `heads` wherever any writer links in its transaction. */
export function createDrizzleMySqlAuditChain(args: { readonly db: unknown; readonly table: AnyMySqlTable; readonly markers: AnyMySqlTable; readonly keyring: AuditKeyring; readonly heads?: AnyMySqlTable }): DrizzleAuditChain {
  return explainMissingDomain(createDrizzleAuditChain({ dialect: mySqlAuditChainDialect(args.db as never), table: args.table, markers: args.markers, keyring: args.keyring, ...(args.heads ? { exclusive: lockedChainStep(args.db, mySqlAuditInlineDialect, args.table, args.markers, args.heads) } : {}) }), "mysql")
}
export type { DrizzleAuditChain }

/** The sealed outbox of a MySql outbox table (docs/spec/audit-chain.md, "Outbox rows"). The activation record lives in `markers`. */
export function createDrizzleMySqlOutboxSealing(args: { readonly db: unknown; readonly table: AnyMySqlTable; readonly markers: AnyMySqlTable; readonly keyring: AuditKeyring; readonly required?: boolean }): DrizzleOutboxSealing {
  return explainMissingDomain(createDrizzleOutboxSealing({ ...args, dialect: mySqlAuditChainDialect(args.db as never) }), "mysql")
}
export { outboxRowSeal, type DrizzleOutboxSealing }
