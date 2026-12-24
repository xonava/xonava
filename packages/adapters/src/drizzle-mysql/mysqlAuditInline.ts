import { eq, type Table } from "drizzle-orm"
import { headColumns, type AuditInlineDialect } from "../drizzle-shared/auditInline"
import { mySqlAuditChainDialect } from "./drizzleAuditChain"

/** MySQL: the upsert takes the row lock; the locking read then sees the latest committed row whatever the snapshot. */
export const mySqlAuditInlineDialect: AuditInlineDialect = {
  name: "mysql",
  chain: (tx) => mySqlAuditChainDialect(tx),
  async lockHead(tx, heads: Table, scope) {
    const columns = headColumns(heads)
    await tx.insert(heads).values({ scope, seq: 0, mac: "" }).onDuplicateKeyUpdate({ set: { scope } })
    const rows = (await tx.select().from(heads).where(eq(columns.scope, scope)).for("update")) as { seq: unknown; mac: string }[]
    return { seq: Number(rows[0]!.seq), mac: rows[0]!.mac }
  },
}
