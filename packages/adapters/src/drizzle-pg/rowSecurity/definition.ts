import { createHash } from "node:crypto"
import type { AnyColumn } from "drizzle-orm"
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core"
import { ConfigurationError, type AbacModuleCatalog, type AbacPolicyEffect } from "@xonava/core/domain"
import { canonicalJsonString } from "@xonava/core/serialization"
import type { DrizzleColumnMap } from "../../drizzle-shared/predicateCompiler"

/** The application actions whose scope governs each SQL command. A command without an action has no policy, so row security refuses it. */
export interface PgRowSecurityActions {
  readonly select?: string
  readonly insert?: string
  readonly update?: string
  readonly delete?: string
}

export type PgRowSecurityCommand = keyof PgRowSecurityActions
export const ROW_SECURITY_COMMANDS: readonly PgRowSecurityCommand[] = ["select", "insert", "update", "delete"]

export interface PgRowSecurityTable {
  /** The registered descriptor: its `tenantField` is the tenant column, and its codec and encrypted fields cannot be used in a policy. */
  readonly entity: { readonly name: string; readonly tenantField?: string; readonly fields: Readonly<Record<string, unknown>> }
  readonly table: AnyPgTable
  readonly columnMap: DrizzleColumnMap
  readonly catalog: AbacModuleCatalog
  readonly actions: PgRowSecurityActions
}

export interface PgRowSecurityDefinition {
  /** The role request connections use. It must not own the tables, be superuser or have BYPASSRLS. */
  readonly appRole: string
  /** A role for migrations, backfills and system jobs: it gets an unrestricted policy on every protected table. Without it, they see no rows. */
  readonly maintenanceRole?: string
  readonly tables: readonly PgRowSecurityTable[]
}

/** The schema of the generated functions and of the signing key. */
export const ROW_SECURITY_SCHEMA = "xonava_rls"
/** Changes when the generated SQL would mean something else for the same policy, so that older generated policies stop matching. */
const GENERATOR_VERSION = 1
/** PostgreSQL truncates longer identifiers, so two roles or tables could become one. */
const IDENTIFIER = /^[^\u0000]{1,63}$/

export const quoteIdentifier = (name: string): string => `"${name.replaceAll("\"", "\"\"")}"`

export function tableNames(table: AnyPgTable): { readonly key: string; readonly sql: string } {
  const { name, schema } = getTableConfig(table)
  return schema === undefined
    ? { key: name, sql: quoteIdentifier(name) }
    : { key: `${schema}.${name}`, sql: `${quoteIdentifier(schema)}.${quoteIdentifier(name)}` }
}

export const sqlTypeName = (column: AnyColumn): string => String((column as unknown as { getSQLType(): string }).getSQLType()).toLowerCase()

/** How a field's column differs from its value, or undefined when it holds the value itself. */
export function storedForm(entry: PgRowSecurityTable, field: string): "encoded" | "encrypted" | undefined {
  type Declared = { readonly durableCodec?: unknown; readonly encrypted?: true | { readonly blindIndex?: { readonly field?: unknown } } }
  const fields = (entry.entity.fields ?? {}) as Readonly<Record<string, Declared | undefined>>
  const declared = Object.hasOwn(fields, field) ? fields[field] : undefined
  if (declared?.encrypted !== undefined || Object.values(fields).some((other) => typeof other?.encrypted === "object" && other.encrypted.blindIndex?.field === field)) return "encrypted"
  return declared?.durableCodec === undefined ? undefined : "encoded"
}

export function tenantColumnOf(entry: PgRowSecurityTable): AnyColumn | undefined {
  const field = entry.entity.tenantField
  if (field === undefined) return undefined
  const column = Object.hasOwn(entry.columnMap, field) ? entry.columnMap[field] : undefined
  if (column === undefined) throw new ConfigurationError(`Row security for "${entry.entity.name}" cannot find the tenant column "${field}". Fix: map the entity's tenantField in columnMap.`)
  return column
}

export function assertRowSecurityDefinition(definition: PgRowSecurityDefinition): void {
  if (!IDENTIFIER.test(definition.appRole)) throw new ConfigurationError("Row security needs `appRole`, the role request connections use. Fix: name a role of at most 63 characters.")
  if (definition.maintenanceRole !== undefined && (!IDENTIFIER.test(definition.maintenanceRole) || definition.maintenanceRole === definition.appRole)) throw new ConfigurationError("Row security's `maintenanceRole` must name a different role from `appRole`. Fix: use a separate role for migrations and system jobs, or omit it.")
  if (definition.tables.length === 0) throw new ConfigurationError("Row security was declared with no tables. Fix: list each table to protect in `tables`.")
  const seen = new Set<string>()
  for (const entry of definition.tables) {
    const { key } = tableNames(entry.table)
    if (seen.has(key)) throw new ConfigurationError(`Row security declares table "${key}" twice. Fix: declare each table once.`)
    seen.add(key)
    tenantColumnOf(entry)
  }
}

interface Clause { readonly field?: unknown; readonly conditions?: readonly unknown[] }

function referencedFields(node: unknown, into: Set<string>): void {
  const clause = node as Clause
  if (typeof clause.field === "string") into.add(clause.field)
  for (const child of clause.conditions ?? []) referencedFields(child, into)
}

/**
 * The identity of one policy as generated for one table: everything that decides what its SQL means. The application computes it from the
 * policies it is applying now and the database compares it with the ones it was generated from, so an edited policy, a remapped column or
 * a changed field type no longer matches and grants nothing until the SQL is regenerated.
 */
export function policyFingerprint(entry: PgRowSecurityTable, policy: {
  readonly effect: AbacPolicyEffect
  readonly priority: number
  readonly payload: { readonly conditions: { readonly systemScope: unknown; readonly userFilters: unknown } }
}, fields: AbacModuleCatalog["fields"]): string {
  const referenced = new Set<string>()
  referencedFields(policy.payload.conditions.systemScope, referenced)
  referencedFields(policy.payload.conditions.userFilters, referenced)
  const columns = [...referenced].sort().map((field) => {
    const column = Object.hasOwn(entry.columnMap, field) ? entry.columnMap[field] : undefined
    return [field, Object.hasOwn(fields, field) ? fields[field]!.type : null, column === undefined ? null : column.name, column === undefined ? null : sqlTypeName(column), storedForm(entry, field) ?? null]
  })
  const tenant = tenantColumnOf(entry)
  return createHash("sha256").update(canonicalJsonString({
    v: GENERATOR_VERSION,
    table: tableNames(entry.table).key,
    tenant: tenant === undefined ? null : [tenant.name, sqlTypeName(tenant)],
    effect: policy.effect,
    priority: policy.priority,
    conditions: { systemScope: policy.payload.conditions.systemScope, userFilters: policy.payload.conditions.userFilters },
    columns,
  })).digest("hex").slice(0, 32)
}
