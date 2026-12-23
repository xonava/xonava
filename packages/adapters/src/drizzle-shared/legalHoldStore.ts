import { and, asc, eq, isNull, type AnyColumn } from "drizzle-orm"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { MAX_ACTIVE_HOLDS, type LegalHold, type LegalHoldRelease, type LegalHoldStore, type LegalHoldTarget } from "@xonava/core/governance"
import { PersistenceError } from "@xonava/core/domain"

type Row = Record<string, unknown>
/** The statements of a drizzle database or transaction this store uses. */
export interface HoldSession {
  select(): { from(table: unknown): { where(condition: unknown): { orderBy(...columns: unknown[]): { limit(count: number): Promise<unknown[]> } } } }
  insert(table: unknown): { values(row: Row): PromiseLike<unknown> }
  update(table: unknown): { set(values: Row): { where(condition: unknown): PromiseLike<unknown> } }
  execute?(statement: unknown): PromiseLike<unknown>
}
export interface LegalHoldDialect {
  /** Runs `work` so that no delete that started earlier is still running when it returns (see the spec). */
  exclusive(work: (session: HoldSession) => Promise<void>): Promise<void>
  affectedRows(result: unknown): number
  /** Runs `work` in a transaction that keeps a hold placement waiting. Absent where there are no interactive transactions. */
  shared?<T>(work: (session: HoldSession) => Promise<T>): Promise<T>
}

function toHold(row: Row): LegalHold {
  const kind = String(row.kind)
  const target: LegalHoldTarget = kind === "tenant" ? { kind } : kind === "entity" ? { kind, entity: String(row.targetType) }
    : kind === "resource" ? { kind, entity: String(row.targetType), id: String(row.targetId) }
    : kind === "subject" ? { kind, subjectType: String(row.targetType), subjectId: String(row.targetId) }
    : (() => { throw new PersistenceError("A stored legal hold has an unknown kind, so holds cannot be read") })()
  return Object.freeze({
    id: String(row.id), tenantId: String(row.tenantId), target: Object.freeze(target), reason: String(row.reason), placedBy: String(row.placedBy), placedAt: new Date(row.placedAt as Date),
    ...(row.releasedAt ? { releasedAt: new Date(row.releasedAt as Date), releasedBy: String(row.releasedBy), releaseReason: String(row.releaseReason) } : {}),
  })
}

export function createDrizzleLegalHoldStore(db: unknown, table: unknown, dialect: LegalHoldDialect): LegalHoldStore {
  const session = db as HoldSession
  const t = table as Record<string, AnyColumn>
  const read = async (where: unknown, from: HoldSession = session): Promise<LegalHold[]> => (await from.select().from(table).where(where).orderBy(asc(t.id!)).limit(MAX_ACTIVE_HOLDS + 1) as Row[]).map(toHold)
  return Object.freeze({
    async place(hold: LegalHold) {
      const target = hold.target
      const row: Row = {
        id: hold.id, tenantId: hold.tenantId, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: hold.tenantId }), kind: target.kind,
        targetType: target.kind === "entity" || target.kind === "resource" ? target.entity : target.kind === "subject" ? target.subjectType : null,
        targetId: target.kind === "resource" ? target.id : target.kind === "subject" ? target.subjectId : null,
        reason: hold.reason, placedBy: hold.placedBy, placedAt: hold.placedAt,
      }
      await dialect.exclusive(async (tx) => { await tx.insert(table).values(row) })
    },
    async release(release: LegalHoldRelease) {
      const active = and(eq(t.tenantId!, release.tenantId), eq(t.id!, release.id), isNull(t.releasedAt!))
      const changed = dialect.affectedRows(await session.update(table).set({ releasedAt: release.releasedAt, releasedBy: release.releasedBy, releaseReason: release.releaseReason }).where(active))
      if (changed === 0) return undefined
      return (await read(and(eq(t.tenantId!, release.tenantId), eq(t.id!, release.id))))[0]
    },
    async active(tenantId: string) {
      return read(and(eq(t.tenantId!, tenantId), isNull(t.releasedAt!)))
    },
    async shield<T>(tenantId: string, work: (active: readonly LegalHold[]) => Promise<T>) {
      const run = async (from: HoldSession) => work(await read(and(eq(t.tenantId!, tenantId), isNull(t.releasedAt!)), from))
      return dialect.shared === undefined ? run(session) : dialect.shared(run)
    },
  })
}
