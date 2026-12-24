/** Membership fields in SQL: the correlated EXISTS of a policy condition, and the members of the rows a repository returns. */
import { and, inArray, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { attachMemberships } from "@xonava/core/entity"
import { stripWidenedFields, widenProjection } from "@xonava/core/persistence"
import type { EntityDescriptor, QueryOptions } from "@xonava/core/persistence"
import { DrizzlePredicateCompiler, assertTextualMember, type DrizzleColumnMap, type PredicateDialect, type PredicateCompilerOptions } from "./predicateCompiler"

/** Members read for one page of rows. Beyond it no row gets the field, which decisions treat as UNKNOWN (fail closed). */
export const MAX_MEMBERSHIP_ROWS = 10_000
const ID_CHUNK = 50

export interface ResolvedMembership {
  readonly table: unknown
  readonly rowColumn: AnyColumn
  readonly memberColumn: AnyColumn
  /** Ties a link row to the outer row (row key and tenant) and leaves out soft-deleted link rows. */
  readonly correlation: (options: PredicateCompilerOptions) => SQL<unknown>
  readonly memberEquals: (member: unknown, options: PredicateCompilerOptions) => SQL<unknown>
}
export type ResolvedMemberships = Readonly<Record<string, ResolvedMembership>>

interface LinkMapping { readonly table: unknown; readonly columnMap: DrizzleColumnMap }

/** Byte-exact column equality; the plain `=` stays first so an index serves it. */
function same(left: AnyColumn, right: AnyColumn, dialect: PredicateDialect | undefined): SQL<unknown> {
  if (dialect === "mysql") return sql`${left} = ${right} and cast(${left} as binary) = cast(${right} as binary)`
  if (dialect === "sqlite") return sql`${left} = ${right} and ${left} = ${right} collate binary`
  return sql`${left} = ${right}`
}

export function resolveMemberships<T>(
  entity: EntityDescriptor<T>,
  outer: LinkMapping,
  lookup: (name: string, namespace?: string) => LinkMapping | undefined,
): ResolvedMemberships | undefined {
  if (entity.memberships === undefined) return undefined
  const primaryKey = (entity.primaryKey ?? "id") as string
  return Object.fromEntries(Object.entries(entity.memberships).map(([name, { link, rowField, memberField }]) => {
    const refuse = (why: string, fix: string): never => { throw new ConfigurationError(`Membership "${name}" of entity "${entity.name}" refused: ${why}. Fix: change the declaration: ${fix}.`) }
    const mapping = lookup(link.name, link.namespace) ?? refuse(`the link entity "${link.name}" is not registered`, `register the link entity and its table with the same registry`)
    if (mapping.table === outer.table) refuse("the link is the entity's own table", "use a separate link table")
    const column = (map: DrizzleColumnMap, field: string): AnyColumn => map[field] ?? refuse(`field "${field}" has no column`, `map it`)
    const pk = column(outer.columnMap, primaryKey)
    const rowColumn = column(mapping.columnMap, rowField)
    const memberColumn = column(mapping.columnMap, memberField)
    const tenant = entity.tenantField === undefined ? undefined
      : [column(mapping.columnMap, (link.tenantField ?? refuse("the link has no tenantField", "declare one")) as string), column(outer.columnMap, entity.tenantField as string)] as const
    const deletedAt = link.deletedAtField === undefined ? undefined : column(mapping.columnMap, link.deletedAtField as string)
    const resolved: ResolvedMembership = {
      table: mapping.table,
      rowColumn,
      memberColumn,
      correlation: (options) => and(
        same(rowColumn, pk, options.dialect),
        tenant ? same(tenant[0], tenant[1], options.dialect) : undefined,
        deletedAt ? isNull(deletedAt) : undefined,
        link.activeRowFilter ? new DrizzlePredicateCompiler(mapping.columnMap, options).compileWhere(link.activeRowFilter) : undefined,
      )!,
      memberEquals: (member, options) => {
        assertTextualMember(memberColumn, options, name)
        return new DrizzlePredicateCompiler(mapping.columnMap, options).compileWhere({ kind: "condition", field: memberField, op: "eq", value: member as string })
      },
    }
    return [name, resolved]
  }))
}

type Row = Record<string, unknown>
type Selecting = { select(fields: Record<string, AnyColumn>): any }

/** Wraps a repository so every row it returns carries its members (hidden from enumeration), read on the same session. */
export function withMemberships<R extends object, T>(repository: R, args: {
  readonly entity: EntityDescriptor<T>
  readonly db: unknown
  readonly table: unknown
  readonly columnMap: DrizzleColumnMap
  readonly dialect: PredicateDialect
  readonly memberships: ResolvedMemberships | undefined
}): R {
  const memberships = args.memberships
  if (memberships === undefined) return repository
  const primaryKey = (args.entity.primaryKey ?? "id") as string
  const pk = args.columnMap[primaryKey]!
  const hydrate = async (rows: readonly unknown[]): Promise<void> => {
    const targets = rows.filter((row): row is Row => typeof row === "object" && row !== null && (row as Row)[primaryKey] != null)
    if (targets.length === 0) return
    const ids = targets.map((row) => row[primaryKey])
    const found: Record<string, Map<string, Set<string>>> = {}
    for (const [name, membership] of Object.entries(memberships)) {
      const byRow = new Map<string, Set<string>>()
      let read = 0
      for (let start = 0; start < ids.length; start += ID_CHUNK / 2) {
        const part = ids.slice(start, start + ID_CHUNK / 2) as never[]
        const chunk: { row: unknown; member: unknown }[] = await (args.db as Selecting)
          .select({ row: membership.rowColumn, member: membership.memberColumn })
          .from(membership.table)
          // The correlation is the same one the policy's EXISTS uses, so a decision sees exactly the links a list sees.
          .where(and(
            inArray(membership.rowColumn, part),
            sql`exists (select 1 from ${args.table} where ${membership.correlation({ dialect: args.dialect })} and ${inArray(pk, part)})`,
          ))
          .limit(MAX_MEMBERSHIP_ROWS + 1 - read)
        read += chunk.length
        if (read > MAX_MEMBERSHIP_ROWS) break
        for (const { row, member } of chunk) {
          if (member == null) continue
          const key = String(row)
          byRow.set(key, (byRow.get(key) ?? new Set()).add(String(member)))
        }
      }
      if (read <= MAX_MEMBERSHIP_ROWS) found[name] = byRow
    }
    for (const row of targets) {
      attachMemberships(row, Object.fromEntries(Object.entries(found).map(([name, byRow]) => [name, [...(byRow.get(String(row[primaryKey])) ?? [])]])))
    }
  }
  const one = async (row: unknown): Promise<unknown> => { await hydrate([row]); return row }
  const base = repository as unknown as Record<string, ((...input: any[]) => Promise<any>) | undefined>
  const wrapped: Record<string, unknown> = { ...(repository as unknown as Row) }
  // An inserted row is left without members: on create a membership is always UNKNOWN.
  for (const method of ["findById", "findOneWhere", "update", "updateOneWhereReturning"]) {
    const inner = base[method]
    if (inner) wrapped[method] = async function (this: unknown, ...input: unknown[]) { return one(await inner.apply(repository, input)) }
  }
  wrapped.findMany = async (options?: QueryOptions, ...rest: unknown[]) => {
    const projection = options?.projection
    const asked = projection ? { ...options, projection: { ...projection, fields: projection.fields.filter((field) => !Object.hasOwn(memberships, field)) } } : options
    const widened = widenProjection(asked, [primaryKey])
    const result = await base.findMany!.apply(repository, [widened.options, ...rest])
    await hydrate(result.rows)
    return { ...result, rows: result.rows.map((row: unknown) => stripWidenedFields(row, widened.stripFields)) }
  }
  return Object.freeze(wrapped) as R
}
