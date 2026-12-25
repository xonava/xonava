/**
 * The legal-hold condition every delete statement of the framework carries, so that it is decided by the same statement that
 * deletes. See docs/spec/data-governance.md for how each database orders a hold against a delete already running.
 */
import { APPROVAL_NAMESPACE } from "@xonava/core/approval"
import { API_KEY_ENTITY, SERVICE_ACCOUNT_ENTITY } from "@xonava/core/machine-identity"
import { NOTIFICATION_ENTITY } from "@xonava/core/notifications"
import { WEBHOOK_DELIVERY_ENTITY, WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { getTableColumns, sql, type AnyColumn, type SQL } from "drizzle-orm"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { governanceEntityKey, LegalHoldError, type EntityGovernance } from "@xonava/core/governance"

/** How a row names its tenant: a tenant column, an execution scope id column, or not at all (any hold then keeps it). */
export type HeldBy = { readonly tenant: string } | { readonly scope: string } | "any"

export interface HoldTables {
  readonly holds: string
  /** MySQL only: the row a delete shares and a hold placement locks. */
  readonly gate?: string
  /** PostgreSQL only: the row a placement updates, locked by a delete whose snapshot may predate that placement. */
  readonly snapshotGate?: string
}

export const pgHoldTables = (schema: string | undefined): HoldTables => {
  const prefix = schema === undefined ? "" : `${schema}.`
  return { holds: `${prefix}governance_holds`, snapshotGate: `${prefix}governance_gate` }
}
export const mysqlHoldTables = (database: string | undefined): HoldTables => {
  const prefix = database === undefined ? "" : `\`${database}\`.`
  return { holds: `${prefix}\`governance_holds\``, gate: `${prefix}\`governance_gate\`` }
}
export const D1_HOLD_TABLES: HoldTables = Object.freeze({ holds: "framework_governance_holds" })

/** The base64url text every tenant scope id starts with (its first 15 bytes are fixed). */
const TENANT_SCOPE_PREFIX = encodeExecutionScopeId({ kind: "tenant", tenantId: "x" }).slice(0, "fscope:v1:".length + 20)

/**
 * True when no active hold keeps a row: none of the row's own tenant or scope, and none at all when the row names neither
 * (`named` is false). Two subqueries, not one with an OR: an OR makes the database compare every active hold with every row,
 * while the first of these is an index lookup and the second runs once per statement.
 */
function free(tables: HoldTables, own: SQL<unknown>, named: SQL<unknown>, share: SQL<unknown>): SQL<unknown> {
  const active = sql.raw(`SELECT 1 FROM ${tables.holds} h WHERE h.released_at IS NULL`)
  return sql`NOT EXISTS (${active} AND ${own}${share}) AND (${named} OR NOT EXISTS (${active}${share}))`
}

function freeText(tables: HoldTables, row: HeldBy, share: string): string {
  const active = `SELECT 1 FROM ${tables.holds} h WHERE h.released_at IS NULL`
  if (row === "any") return `NOT EXISTS (${active}${share})`
  // A bare column name would bind to the holds table inside the subquery, not to the row under deletion.
  if (/^(tenant_id|scope_id)$/.test("tenant" in row ? row.tenant : row.scope)) throw new LegalHoldError("unqualified hold column")
  const [own, named] = "tenant" in row
    ? [`h.tenant_id = ${row.tenant}`, `${row.tenant} IS NOT NULL`]
    : [`h.scope_id = ${row.scope}`, `${row.scope} LIKE '${TENANT_SCOPE_PREFIX}%'`]
  return `NOT EXISTS (${active} AND ${own}${share}) AND (${named} OR NOT EXISTS (${active}${share}))`
}

/**
 * What a deleting statement evaluates before it reads the holds, ending in `AND `. On MySQL it shares the gate row. On
 * PostgreSQL READ COMMITTED reads holds as they are and pays nothing; an older snapshot locks the gate row and fails with a
 * serialization error when a hold was placed after it. The outer SELECT names no column of the row under deletion, so PostgreSQL
 * runs it once per statement and not once per row.
 */
function gatePrefix(tables: HoldTables): string {
  if (tables.gate !== undefined) return `EXISTS (SELECT 1 FROM ${tables.gate} g WHERE g.id = 1 FOR SHARE) AND `
  if (tables.snapshotGate === undefined) return ""
  return `(SELECT CASE WHEN current_setting('transaction_isolation') = 'read committed' THEN true ELSE EXISTS (SELECT 1 FROM ${tables.snapshotGate} g WHERE g.id = 1 FOR SHARE) END) AND `
}

/**
 * True for a row no active hold keeps. `lock` is for a statement that deletes: a count never locks. A missing holds table makes
 * the statement fail, so nothing is deleted when holds cannot be read.
 */
export function notHeld(tables: HoldTables, row: HeldBy, lock = true): string {
  const share = lock && tables.gate !== undefined ? " FOR SHARE" : ""
  const gate = lock ? gatePrefix(tables) : ""
  return `(${gate}${freeText(tables, row, share)})`
}

/** A literal inside the statement, so a guard binds no parameter (D1 allows 100). Backslashes are refused: MySQL reads them as escapes. */
function literal(value: string): string {
  if (value.includes("\\") || value.includes("\0")) throw new LegalHoldError(value)
  return `'${value.replaceAll("'", "''")}'`
}

export interface GovernedDelete {
  /** True for a row of the entity that may be deleted. */
  readonly allowed: SQL<unknown>
  /** True for a row a hold keeps. */
  readonly held: SQL<unknown>
  readonly refusal: () => LegalHoldError
}

/**
 * The guard of an entity's own deletes; `undefined` for an entity without a `governance` declaration. `asText` renders a column as
 * the text holds compare with.
 */
export function governedDelete(args: {
  readonly tables: HoldTables
  readonly entity: { readonly name: string; readonly namespace?: string; readonly primaryKey?: string; readonly tenantField?: string; readonly governance?: EntityGovernance }
  readonly columns: Readonly<Record<string, AnyColumn | undefined>>
  readonly asText: (column: AnyColumn) => SQL<unknown>
}): GovernedDelete | undefined {
  const { entity, columns, tables } = args
  const name = governanceEntityKey(entity)
  const column = (field: string): AnyColumn => {
    const found = columns[field]
    if (found === undefined) throw new LegalHoldError(name)
    return found
  }
  if (entity.governance === undefined) {
    // Framework rows: any hold of their tenant keeps them.
    const tenantField = entity.namespace === APPROVAL_NAMESPACE ? entity.tenantField : TENANT_ENTITIES.has(name) || name === "xonava.admin:jobs" ? "tenantId" : undefined
    if (tenantField !== undefined) {
      const tenant = column(tenantField)
      return Object.freeze({ allowed: tenantNotHeld(tables, tenant), held: sql`NOT ${tenantNotHeld(tables, tenant, false)}`, refusal: () => new LegalHoldError(name) })
    }
    // The operator prunes on D1 delete through these. A job's history has no guard of its own: it goes in the batch of its job.
    if (name === "xonava.admin:outboxDeliveryRecords") return Object.freeze({ allowed: tenantNotHeld(tables, undefined), held: sql`NOT ${tenantNotHeld(tables, undefined, false)}`, refusal: () => new LegalHoldError(name) })
    if (!SCOPED_ENTITIES.has(name)) return undefined
    const scope = column("scopeId")
    return Object.freeze({ allowed: scopeColumnNotHeld(tables, scope), held: sql`NOT ${scopeColumnNotHeld(tables, scope, false)}`, refusal: () => new LegalHoldError(name) })
  }
  const key = args.asText(column(entity.primaryKey ?? "id"))
  const subject = entity.governance.subject
  const share = tables.gate !== undefined ? sql.raw(" FOR SHARE") : sql``
  const gate = sql.raw(gatePrefix(tables))
  const tenant = entity.tenantField === undefined ? sql`` : sql` AND h.tenant_id = ${args.asText(column(entity.tenantField))}`
  const bySubject = subject === undefined ? sql`` : sql` OR (h.kind = 'subject' AND h.target_type = ${sql.raw(literal(subject.type))} AND h.target_id = ${args.asText(column(subject.field))})`
  const covered = sql`(h.kind = 'tenant' OR (h.kind = 'entity' AND h.target_type = ${sql.raw(literal(name))}) OR (h.kind = 'resource' AND h.target_type = ${sql.raw(literal(name))} AND h.target_id = ${key})${bySubject})`
  const exists = sql`EXISTS (SELECT 1 FROM ${sql.raw(tables.holds)} h WHERE h.released_at IS NULL${tenant} AND ${covered}${share})`
  return Object.freeze({ allowed: sql`(${gate}NOT ${exists})`, held: sql`${exists}`, refusal: () => new LegalHoldError(name) })
}

const TENANT_ENTITIES: ReadonlySet<string> = new Set([WEBHOOK_ENDPOINT_ENTITY.name, WEBHOOK_DELIVERY_ENTITY.name, NOTIFICATION_ENTITY.name])
/** Machine identity rows name their tenant in an execution scope id. */
const SCOPED_ENTITIES: ReadonlySet<string> = new Set([SERVICE_ACCOUNT_ENTITY.name, API_KEY_ENTITY.name])

function scopeColumnNotHeld(tables: HoldTables, scope: AnyColumn, lock = true): SQL<unknown> {
  const share = lock && tables.gate !== undefined ? sql.raw(" FOR SHARE") : sql``
  const gate = lock ? sql.raw(gatePrefix(tables)) : sql``
  return sql`(${gate}${free(tables, sql`h.scope_id = ${scope}`, sql`${scope} LIKE ${sql.raw(`'${TENANT_SCOPE_PREFIX}%'`)}`, share)})`
}

/** The guard of a drizzle statement over a table with an optional tenant column. */
export function tenantNotHeld(tables: HoldTables, tenant: AnyColumn | undefined, lock = true): SQL<unknown> {
  if (tenant === undefined) return sql.raw(notHeld(tables, "any", lock)) as SQL<unknown>
  const share = lock && tables.gate !== undefined ? sql.raw(" FOR SHARE") : sql``
  const gate = lock ? sql.raw(gatePrefix(tables)) : sql``
  return sql`(${gate}${free(tables, sql`h.tenant_id = ${tenant}`, sql`${tenant} IS NOT NULL`, share)})`
}

export function auditNotHeld(table: unknown, tables: HoldTables, lock = true): SQL<unknown> {
  return tenantNotHeld(tables, (getTableColumns(table as never) as Record<string, AnyColumn | undefined>).tenantId, lock)
}

/** Throws when a hold keeps a row the delete would have removed. The delete statement carries the guard too. */
export async function refuseIfHeld(db: unknown, table: unknown, guard: GovernedDelete | undefined, where: SQL<unknown> | undefined): Promise<void> {
  if (guard === undefined) return
  const session = db as { select: (fields: unknown) => { from: (t: unknown) => { where: (c: unknown) => { limit: (n: number) => Promise<unknown[]> } } } }
  const kept = await session.select({ one: sql`1` }).from(table).where(where === undefined ? guard.held : sql`(${where}) AND ${guard.held}`).limit(1)
  if (kept.length > 0) throw guard.refusal()
}

export interface SemanticHolds {
  readonly tables: (table: unknown) => HoldTables
  readonly asText: (column: AnyColumn) => SQL<unknown>
}

/** The guard of an audit chain scope (`t:<tenant>`, or `g` for records without a tenant, which any hold keeps). */
export function scopeNotHeld(tables: HoldTables, scope: string): SQL<unknown> {
  const tenant = scope.startsWith("t:") ? sql` AND h.tenant_id = ${scope.slice(2)}` : sql``
  const share = tables.gate === undefined ? sql`` : sql.raw(" FOR SHARE")
  const gate = sql.raw(gatePrefix(tables))
  return sql`(${gate}NOT EXISTS (SELECT 1 FROM ${sql.raw(tables.holds)} h WHERE h.released_at IS NULL${tenant}${share}))`
}
