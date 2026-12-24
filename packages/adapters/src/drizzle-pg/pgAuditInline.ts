import type { Table } from "drizzle-orm"
import { headColumns, type AuditInlineDialect } from "../drizzle-shared/auditInline"
import { pgAuditChainDialect } from "./drizzleAuditChain"

/** PostgreSQL: the upsert takes the row lock and returns the latest committed row; a stale snapshot above READ COMMITTED fails to serialize. */
export const pgAuditInlineDialect: AuditInlineDialect = {
  name: "postgresql",
  chain: (tx) => pgAuditChainDialect(tx),
  async lockHead(tx, heads: Table, scope) {
    const columns = headColumns(heads)
    const rows = (await tx.insert(heads).values({ scope, seq: 0, mac: "" }).onConflictDoUpdate({ target: columns.scope, set: { scope } }).returning()) as { seq: unknown; mac: string }[]
    return { seq: Number(rows[0]!.seq), mac: rows[0]!.mac }
  },
}
