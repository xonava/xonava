import type { Table } from "drizzle-orm"
import { assertAuditChainHead, linkAuditSeals, type AuditRecord, type AuditSealer } from "@xonava/core/events"
import { createDrizzleAuditChainStore } from "../drizzle-shared/auditChainStore"
import type { AuditInlineTables } from "../drizzle-shared/auditInline"
import { sealedAuditColumns } from "../drizzle-shared/auditSeal"
import { d1AuditChainDialect } from "./drizzleAuditChain"

/** D1 needs no head table: a batch carries the link, and the unique (scope, seq) index is its condition. */
export type D1AuditInlineTables = Pick<AuditInlineTables, "keyring" | "markers">

/**
 * Seals and links the audit records of one batch before it is sent, continuing from the chain head read now. The batch inserts them
 * already linked; if another writer took a position meanwhile, the unique index fails the whole batch and the caller runs it again.
 */
export async function linkD1AuditRecords(args: { readonly db: unknown; readonly table: Table; readonly inline: D1AuditInlineTables; readonly sealer: AuditSealer; readonly records: readonly AuditRecord[] }): Promise<ReadonlyMap<AuditRecord, Record<string, unknown>>> {
  const columns = new Map<AuditRecord, Record<string, unknown>>()
  if (args.records.length === 0) return columns
  const store = createDrizzleAuditChainStore({ dialect: d1AuditChainDialect(args.db as never), table: args.table, markers: args.inline.markers, deleteExpiredWhere: async () => { throw new Error("the inline linker does not prune") } })
  const sealed: { record: AuditRecord; columns: Record<string, unknown> }[] = []
  for (const record of args.records) sealed.push({ record, columns: await sealedAuditColumns(args.sealer, record) })
  for (const scope of [...new Set(sealed.map((entry) => entry.columns.chainScope as string))].sort()) {
    const own = sealed.filter((entry) => entry.columns.chainScope === scope)
    const head = await store.head(scope)
    await assertAuditChainHead(args.inline.keyring, scope, head)
    const links = await linkAuditSeals(args.inline.keyring, scope, head, own.map((entry) => ({ id: entry.record.id, seal: entry.columns.seal as string })))
    links.forEach((link, index) => columns.set(own[index]!.record, { ...own[index]!.columns, chainSeq: link.seq, chainPrev: link.prev, chainMac: link.mac, chainKid: link.kid }))
  }
  return columns
}
