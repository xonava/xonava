import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lte, notLike, sql, type AnyColumn, type SQL, type Table } from "drizzle-orm"
import { scopeNotHeld, type HoldTables } from "./holdGuard"
import { ConfigurationError } from "@xonava/core/domain"
import { AUDIT_ACTIVATION_SCOPE, type AuditActivationStore, type AuditSeal, type AuditChainLink, type AuditChainPruneStore, type AuditChainReader, type AuditChainRow, type AuditChainWriter, type AuditPruneMarker } from "@xonava/core/events"

/** The builder surface the three Drizzle dialects share. The store never writes dialect SQL itself except through `DrizzleAuditChainDialect`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any

export interface DrizzleAuditChainDialect {
  readonly db: AnyDb
  /** Runs the queries `build` returns in one atomic step (a transaction, or a D1 batch) and returns their raw results. */
  atomic(build: (db: AnyDb) => unknown[]): Promise<unknown[]>
  affectedRows(result: unknown): number
  isUniqueViolation(error: unknown): boolean
  /** `column` is older than `olderThanMs` by the database clock. */
  expired(column: AnyColumn, olderThanMs: number): SQL
  /** Inserts a marker row, ignoring one that is already there. */
  /** Inserts a marker unless it exists; with `where`, only when it holds (a chain prune a legal hold refused writes none). */
  insertMarker(db: AnyDb, table: Table, values: Record<string, unknown>, where?: SQL): unknown
  holdTables(table: Table): HoldTables
}

const AUDIT_COLUMNS = ["id", "createdAt", "tenantId", "action", "resourceType", "resourceId", "actorId", "actorType", "oldValue", "newValue", "metadata", "seal", "sealKid", "fieldDigests", "erased", "chainScope", "chainSeq", "chainPrev", "chainMac", "chainKid"] as const
const MARKER_COLUMNS = ["scope", "throughSeq", "throughMac", "at", "kid", "mac"] as const

function columnsOf(table: Table, names: readonly string[], what: string): Record<string, AnyColumn> {
  const columns = getTableColumns(table as never) as Record<string, AnyColumn | undefined>
  const missing = names.filter((name) => columns[name] === undefined)
  if (missing.length > 0) throw new ConfigurationError(`The ${what} table has no ${missing.join(", ")} column. Fix: apply the audit chain migration (0015 on PostgreSQL, 0017 on MySQL, 0016 on D1) and use the framework schema table.`)
  return columns as Record<string, AnyColumn>
}

const json = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value ?? null)
const nullable = <T>(value: T | null | undefined): T | null => (value === undefined ? null : value)
const millis = (value: unknown): number => (value instanceof Date ? value.getTime() : Number(value))

function toRow(raw: Record<string, unknown>): AuditChainRow {
  return {
    id: String(raw.id), createdAtMs: millis(raw.createdAt), tenantId: nullable(raw.tenantId as string | null), action: String(raw.action), resourceType: String(raw.resourceType),
    resourceId: String(raw.resourceId), actorId: String(raw.actorId), actorType: String(raw.actorType), oldValue: json(raw.oldValue), newValue: json(raw.newValue), metadata: json(raw.metadata),
    ...(raw.reason === null || raw.reason === undefined ? {} : { reason: String(raw.reason) }),
    seal: nullable(raw.seal as string | null), sealKid: nullable(raw.sealKid as string | null),
    fieldDigests: raw.fieldDigests === null || raw.fieldDigests === undefined ? null : (json(raw.fieldDigests) as Record<string, { d: string; s?: string }>), erased: nullable(raw.erased as string | null),
    chainScope: nullable(raw.chainScope as string | null), chainSeq: raw.chainSeq === null || raw.chainSeq === undefined ? null : Number(raw.chainSeq),
    chainPrev: nullable(raw.chainPrev as string | null), chainMac: nullable(raw.chainMac as string | null), chainKid: nullable(raw.chainKid as string | null),
  }
}

const toMarker = (raw: Record<string, unknown>): AuditPruneMarker => ({ scope: String(raw.scope), throughSeq: Number(raw.throughSeq), throughMac: String(raw.throughMac), at: Number(raw.at), kid: String(raw.kid), mac: String(raw.mac) })

export interface DrizzleAuditChainStoreOptions {
  readonly dialect: DrizzleAuditChainDialect
  readonly table: Table
  readonly markers: Table
  /** Deletes up to `limit` expired rows that also satisfy `extra`; the dialect's own prune statement (skip-locked, ordered or subselect). */
  readonly deleteExpiredWhere: (extra: SQL, olderThanMs: number, limit: number) => Promise<number>
}

export type DrizzleAuditChainStore = AuditChainReader & AuditChainWriter & AuditChainPruneStore & AuditActivationStore & {
  /** The sealed, unlinked records among `ids`, oldest first: what one transaction links of its own writes. */
  pendingByIds(ids: readonly string[]): Promise<readonly AuditChainRow[]>
}

/** One implementation of the chain's reads, writes and prune steps for every dialect; the dialect supplies atomicity, the clock and error codes. */
export function createDrizzleAuditChainStore(options: DrizzleAuditChainStoreOptions): DrizzleAuditChainStore {
  const { dialect, table, markers } = options
  const t = columnsOf(table, AUDIT_COLUMNS, "audit")
  const m = columnsOf(markers, MARKER_COLUMNS, "audit chain marker")
  const db = dialect.db
  const sealedPending = and(isNotNull(t.seal!), isNull(t.chainSeq!))!

  const distinct = async (column: AnyColumn, from: Table, where: SQL | undefined, limit: number): Promise<string[]> => {
    const rows = (await db.selectDistinct({ value: column }).from(from).where(where).limit(limit)) as { value: string }[]
    return rows.map((row) => row.value)
  }
  const markerRows = async (scope: string): Promise<AuditPruneMarker[]> => ((await db.select().from(markers).where(eq(m.scope!, scope)).orderBy(asc(m.throughSeq!))) as Record<string, unknown>[]).map(toMarker)

  return {
    async scopes() {
      const [linked, marked] = await Promise.all([distinct(t.chainScope!, table, isNotNull(t.chainScope!), 100_000), distinct(m.scope!, markers, notLike(m.scope!, "@%"), 100_000)])
      return [...new Set([...linked, ...marked])]
    },
    async linked(scope, afterSeq, limit) {
      const rows = (await db.select().from(table).where(and(eq(t.chainScope!, scope), gt(t.chainSeq!, afterSeq))).orderBy(asc(t.chainSeq!)).limit(limit)) as Record<string, unknown>[]
      return rows.map(toRow)
    },
    async pending(afterId, limit) {
      const where = afterId === null ? sealedPending : and(sealedPending, gt(t.id!, afterId))
      return ((await db.select().from(table).where(where).orderBy(asc(t.id!)).limit(limit)) as Record<string, unknown>[]).map(toRow)
    },
    markers: markerRows,
    async unprotected() {
      const rows = (await db.select({ count: sql<number>`count(*)`, newest: sql<unknown>`max(${t.createdAt!})` }).from(table).where(and(isNull(t.seal!), isNull(t.chainSeq!)))) as { count: unknown; newest: unknown }[]
      return { count: Number(rows[0]?.count ?? 0), newestAtMs: rows[0]?.newest === null || rows[0]?.newest === undefined ? null : millis(rows[0].newest) }
    },
    async activation() {
      const rows = (await db.select().from(markers).where(eq(m.scope!, AUDIT_ACTIVATION_SCOPE)).limit(1)) as Record<string, unknown>[]
      return rows[0] === undefined ? undefined : toMarker(rows[0])
    },
    async unsealed(afterId, limit) {
      const unsealedWhere = and(isNull(t.seal!), isNull(t.chainSeq!))!
      const where = afterId === null ? unsealedWhere : and(unsealedWhere, gt(t.id!, afterId))
      return ((await db.select().from(table).where(where).orderBy(asc(t.id!)).limit(limit)) as Record<string, unknown>[]).map(toRow)
    },
    async adopt(seals: readonly { readonly id: string; readonly seal: AuditSeal }[]) {
      const results = await dialect.atomic((tx) => seals.map(({ id, seal }) => tx.update(table).set({ seal: seal.seal, sealKid: seal.sealKid, fieldDigests: JSON.stringify(seal.fieldDigests), chainScope: seal.chainScope }).where(and(eq(t.id!, id), isNull(t.seal!), isNull(t.chainSeq!)))))
      return results.reduce<number>((total, result) => total + dialect.affectedRows(result), 0)
    },
    async writeActivation(marker: AuditPruneMarker) {
      await dialect.atomic((tx) => [dialect.insertMarker(tx, markers, { scope: marker.scope, throughSeq: marker.throughSeq, throughMac: marker.throughMac, at: marker.at, kid: marker.kid, mac: marker.mac })])
    },
    async pendingScopes(limit) { return distinct(t.chainScope!, table, sealedPending, limit) },
    async head(scope) {
      const rows = (await db.select().from(table).where(and(eq(t.chainScope!, scope), isNotNull(t.chainSeq!))).orderBy(desc(t.chainSeq!)).limit(1)) as Record<string, unknown>[]
      const row = rows[0] === undefined ? undefined : toRow(rows[0])
      const marker = (await markerRows(scope)).at(-1)
      if (row && (!marker || row.chainSeq! >= marker.throughSeq)) return { seq: row.chainSeq!, mac: row.chainMac ?? "", row }
      return marker ? { seq: marker.throughSeq, mac: marker.throughMac, marker } : undefined
    },
    async pendingOf(scope, limit) {
      return ((await db.select().from(table).where(and(eq(t.chainScope!, scope), sealedPending)).orderBy(asc(t.createdAt!), asc(t.id!)).limit(limit)) as Record<string, unknown>[]).map(toRow)
    },
    async pendingByIds(ids) {
      return ((await db.select().from(table).where(and(inArray(t.id!, [...ids]), sealedPending)).orderBy(asc(t.createdAt!), asc(t.id!))) as Record<string, unknown>[]).map(toRow)
    },
    async append(scope: string, links: readonly AuditChainLink[]) {
      try {
        await dialect.atomic((tx) => links.map((link: AuditChainLink) => tx.update(table).set({ chainSeq: link.seq, chainPrev: link.prev, chainMac: link.mac, chainKid: link.kid }).where(and(eq(t.id!, link.id), eq(t.chainScope!, scope), isNull(t.chainSeq!)))))
        return "ok"
      } catch (error) {
        if (dialect.isUniqueViolation(error)) return "conflict"
        throw error
      }
    },
    async deleteUnprotectedExpired(olderThanMs, limit) { return options.deleteExpiredWhere(and(isNull(t.seal!), isNull(t.chainSeq!))!, olderThanMs, limit) },
    async leading(scope, olderThanMs, limit) {
      const expired = sql<number>`CASE WHEN ${dialect.expired(t.createdAt!, olderThanMs)} THEN 1 ELSE 0 END`
      const rows = (await db.select({ seq: t.chainSeq!, mac: t.chainMac!, expired }).from(table).where(and(eq(t.chainScope!, scope), isNotNull(t.chainSeq!))).orderBy(asc(t.chainSeq!)).limit(limit)) as { seq: unknown; mac: string; expired: unknown }[]
      return rows.map((row) => ({ seq: Number(row.seq), mac: row.mac, expired: Number(row.expired) === 1 }))
    },
    async deleteThrough(scope, throughSeq, marker) {
      // Any hold of the scope's tenant keeps the whole chain: a prune removes only a prefix, so it cannot skip one record.
      const unheld = scopeNotHeld(dialect.holdTables(table), scope)
      const results = await dialect.atomic((tx) => [
        tx.delete(table).where(and(eq(t.chainScope!, scope), isNotNull(t.chainSeq!), lte(t.chainSeq!, throughSeq), unheld)),
        dialect.insertMarker(tx, markers, { scope: marker.scope, throughSeq: marker.throughSeq, throughMac: marker.throughMac, at: marker.at, kid: marker.kid, mac: marker.mac }, unheld),
      ])
      return dialect.affectedRows(results[0])
    },
  }
}

