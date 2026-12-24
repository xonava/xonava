import { eq, getTableColumns, getTableName, type AnyColumn, type Table } from "drizzle-orm"
import { ConfigurationError, TransactionRolledBackError } from "@xonava/core/domain"
import { assertAuditChainHead, buildAuditChainLinks, type AuditChainRow, type AuditChainWriter, type AuditKeyring, type AuditRecord } from "@xonava/core/events"
import { createDrizzleAuditChainStore, type DrizzleAuditChainDialect, type DrizzleAuditChainStore } from "./auditChainStore"
import { classifyPersistenceFailure } from "./errors"

/**
 * Linking in the business transaction (`audit.link: "transaction"`, docs/spec/audit-chain.md). The sink inserts the sealed record as
 * always and notes it here; the provider links every noted record as the last write before COMMIT, so the chain's head lock is held
 * only for the link. Lock order: business rows first, then chain heads in (table, scope) order. A holder of a head lock takes nothing
 * but later heads and its own audit rows, so no cycle can form with another writer or with the chainer.
 */
export interface AuditInlineTables {
  /** The keyring records are linked with; the sink's sealer must be built from the same keys. */
  readonly keyring: AuditKeyring
  readonly markers: Table
  /** The `auditChainHeads` table: one row per chain, the lock and the newest link as its last writer left it. */
  readonly heads: Table
}

type HeadRow = { readonly seq: number; readonly mac: string }
/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyTx = any

/** The dialect part: take the head row's lock (creating the row) and return its latest committed content. */
export type LockAuditHead = (tx: AnyTx, heads: Table, scope: string) => Promise<HeadRow>

export interface AuditInlineDialect {
  readonly name: "postgresql" | "mysql"
  readonly lockHead: LockAuditHead
  chain(tx: AnyTx): DrizzleAuditChainDialect
}

export function headColumns(heads: Table): { scope: AnyColumn; seq: AnyColumn; mac: AnyColumn } {
  const columns = getTableColumns(heads as never) as Record<string, AnyColumn | undefined>
  if (!columns.scope || !columns.seq || !columns.mac) throw new ConfigurationError("The audit chain heads table has no scope, seq and mac columns. Fix: apply the audit coverage migration (0023 on PostgreSQL, 0025 on MySQL) and use the framework auditChainHeads table.")
  return columns as { scope: AnyColumn; seq: AnyColumn; mac: AnyColumn }
}

/** The chain store on an open transaction: its atomic steps are plain statements of that transaction. */
function storeOn(dialect: AuditInlineDialect, tx: AnyTx, table: Table, markers: Table): DrizzleAuditChainStore {
  const base = dialect.chain(tx)
  return createDrizzleAuditChainStore({
    dialect: { ...base, db: tx, atomic: async (build) => { const results: unknown[] = []; for (const query of build(tx)) results.push(await (query as PromiseLike<unknown>)); return results } },
    table, markers, deleteExpiredWhere: async () => { throw new ConfigurationError("The inline linker does not prune. Fix: use the audit retention.") },
  })
}

const moveHead = (tx: AnyTx, heads: Table, scope: string, head: HeadRow): Promise<unknown> => tx.update(heads).set({ seq: head.seq, mac: head.mac }).where(eq(headColumns(heads).scope, scope))

interface Pending { readonly table: Table; readonly tables: AuditInlineTables; readonly dialect: AuditInlineDialect; readonly ids: Set<string> }
const queues = new WeakMap<object, Map<string, Pending>>()

/** Notes a record the transaction `tx` inserted and must link before it commits. */
export function queueAuditLink(tx: object, dialect: AuditInlineDialect, table: Table, tables: AuditInlineTables, record: AuditRecord): void {
  let queue = queues.get(tx)
  if (queue === undefined) queues.set(tx, (queue = new Map()))
  const name = getTableName(table as never)
  let pending = queue.get(name)
  if (pending === undefined) queue.set(name, (pending = { table, tables, dialect, ids: new Set() }))
  pending.ids.add(record.id)
}

/** Refuses a record that asks for linking where it cannot be linked. */
export function refuseUnlinkable(record: AuditRecord, linkable: boolean): void {
  if (record.link === "transaction" && !linkable) throw new ConfigurationError("The audit record asks to be linked in its transaction and this write cannot do that. Fix: give the audit sink a sealer and the inline chain tables and write inside a transaction, or remove audit.link.")
}

/**
 * Links what `tx` noted. Records a savepoint rolled back are no longer there and are skipped. A lost race, a deadlock or a
 * serialization failure becomes TransactionRolledBackError: COMMIT was not sent, so the whole operation is safe to run again.
 */
export async function flushAuditLinks(tx: object, name: AuditInlineDialect["name"]): Promise<void> {
  const queue = queues.get(tx)
  if (queue === undefined) return
  queues.delete(tx)
  try {
    for (const [, { table, tables, dialect, ids }] of [...queue].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const store = storeOn(dialect, tx, table, tables.markers)
      const all = [...ids]
      const rows: AuditChainRow[] = []
      for (let index = 0; index < all.length; index += 500) rows.push(...await store.pendingByIds(all.slice(index, index + 500)))
      for (const scope of [...new Set(rows.map((row) => row.chainScope!))].sort()) {
        const own = rows.filter((row) => row.chainScope === scope).sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1))
        const locked = await dialect.lockHead(tx, tables.heads, scope)
        // The table read may be an older snapshot (MySQL); the head row is the latest. A head row left behind by a writer that did
        // not maintain it is older than the table. So the higher sequence number is the head.
        const read = await store.head(scope)
        await assertAuditChainHead(tables.keyring, scope, read)
        const links = await buildAuditChainLinks(tables.keyring, scope, read !== undefined && read.seq >= locked.seq ? read : locked.seq > 0 ? locked : undefined, own)
        if (links.length !== own.length) throw new ConfigurationError(`Audit linking of scope ${scope} is refused: a record written by this transaction does not match its seal. Fix: check that the sealer and the linker use the same keys and that no trigger rewrites audit rows.`)
        if ((await store.append(scope, links)) === "conflict") throw new TransactionRolledBackError("The transaction was rolled back: another writer took the next audit chain position", { dialect: name, reason: "audit-chain-conflict" }, "serialization_failure")
        const last = links[links.length - 1]!
        await moveHead(tx, tables.heads, scope, { seq: last.seq, mac: last.mac })
      }
    }
  } catch (error) {
    if (error instanceof TransactionRolledBackError) throw error
    const kind = classifyPersistenceFailure(error, name)
    if (kind === "deadlock" || kind === "serialization_failure") throw new TransactionRolledBackError("The transaction was rolled back while linking its audit record", { dialect: name, reason: "audit-chain-conflict" }, kind)
    throw error
  }
}

/** Forgets the notes of a transaction that will not commit. */
export function discardAuditLinks(tx: object): void { queues.delete(tx) }

/**
 * One chainer step under the head lock, so the chainer and inline writers take turns on a chain instead of colliding. A conflict is
 * thrown out of the transaction, so MySQL rolls back the links written before the duplicate.
 */
export function lockedChainStep(db: AnyTx, dialect: AuditInlineDialect, table: Table, markers: Table, heads: Table): NonNullable<AuditChainWriter["exclusive"]> {
  const conflict = Symbol("audit-chain-conflict")
  return async <T>(scope: string, step: (locked: AuditChainWriter) => Promise<T>): Promise<T> => {
    let lost: unknown
    try {
      return await db.transaction(async (tx: AnyTx) => {
        await dialect.lockHead(tx, heads, scope)
        const store = storeOn(dialect, tx, table, markers)
        return step({
          ...store,
          async append(of, links) {
            const result = await store.append(of, links)
            if (result === "conflict") { lost = result; throw conflict }
            const last = links[links.length - 1]!
            await moveHead(tx, heads, of, { seq: last.seq, mac: last.mac })
            return result
          },
        })
      }, { isolationLevel: "read committed" })
    } catch (error) {
      if (lost !== undefined && error === conflict) return "conflict" as T
      throw error
    }
  }
}
