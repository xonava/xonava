import type { SchemaState } from "@xonava/core/admin"
import { addDomainsCommand, domainOfMigration, FRAMEWORK_DOMAIN_DEPENDENCIES, FRAMEWORK_DOMAINS, migrationsOf, type FrameworkDomain } from "../drizzle-shared/frameworkDomains"
import { FRAMEWORK_SCHEMA_VERSION_TABLE } from "../drizzle-shared/frameworkSchema"

export type SchemaRefusal = "SCHEMA_AHEAD" | "SCHEMA_UNVERSIONED" | "SCHEMA_INCONSISTENT" | "SCHEMA_OUTDATED" | "SCHEMA_TABLES_EXIST"

export interface SchemaClassification {
  readonly state: SchemaState
  /** The ids of the selected domains that are not recorded, in the order they are applied. */
  readonly pending: readonly string[]
  /** Recorded ids this build does not ship. */
  readonly unknown: readonly string[]
  /** The domains the database holds completely. */
  readonly applied: readonly FrameworkDomain[]
  /** For a database of the 0.14 chain: the ids an adoption records without running them. */
  readonly adopt: readonly string[]
  /** Whether an apply may run. */
  readonly canApply: boolean
  readonly reason?: SchemaRefusal
  readonly explanation?: string
}

export interface ClassifyInput {
  /** The migration ids this build ships (`<domain>/<file>`), in order. */
  readonly shipped: readonly string[]
  /** The selected domains with everything they need, in order. */
  readonly domains: readonly FrameworkDomain[]
  /** The ids the schema version table records, or null when that table does not exist. */
  readonly recorded: readonly string[] | null
  /** The framework tables the database holds, by name. */
  readonly tables: readonly string[]
  /** The domain of every framework table name. */
  readonly tableDomains: ReadonlyMap<string, FrameworkDomain>
  /** The records of the chain that shipped up to 0.14, and the quota file of the first 0.15 builds. */
  readonly legacy: { readonly release: readonly string[]; readonly quotas: string }
}

const sameSet = (left: ReadonlySet<string>, right: readonly string[]): boolean => left.size === right.length && right.every((id) => left.has(id))

/**
 * Decides how a database stands against the shipped migrations. This is the only place that turns records into a state, so `status`,
 * `apply` and `doctor` agree. Anything it cannot prove (a newer or older schema, records out of order, tables nobody recorded)
 * forbids an apply.
 *
 * A domain is recorded twice: under its own name when its first file starts, and as `<domain>/<file>` when that file is done. A name
 * without the file is a run that stopped in the middle (possible on MySQL, where every statement commits), and is continued.
 */
export function classifySchema(input: ClassifyInput): SchemaClassification {
  const { shipped, domains, legacy } = input
  const have = new Set(input.recorded ?? [])
  const known = new Set<string>([...shipped, ...FRAMEWORK_DOMAINS])
  const old = new Set([...have].filter((id) => legacy.release.includes(id) || id === legacy.quotas))
  const unknown = [...have].filter((id) => !known.has(id) && !old.has(id))
  const pending = migrationsOf(shipped, domains).filter((id) => !have.has(id))
  const applied = FRAMEWORK_DOMAINS.filter((domain) => migrationsOf(shipped, [domain]).every((id) => have.has(id)))
  const refuse = (state: SchemaState, reason: SchemaRefusal, explanation: string): SchemaClassification => ({ state, pending, unknown, applied, adopt: [], canApply: false, reason, explanation })

  if (unknown.length > 0) {
    return refuse("ahead", "SCHEMA_AHEAD", `the database records migrations this version does not ship (${unknown.join(", ")}): it holds a newer framework schema; upgrade @xonava/adapters, never apply older migrations over it`)
  }
  const managed = [...have].some((id) => known.has(id))
  if (!managed && old.size > 0) {
    const withQuotas = sameSet(old, [...legacy.release, legacy.quotas])
    if (!withQuotas && !sameSet(old, legacy.release)) {
      return refuse("outdated", "SCHEMA_OUTDATED", "the database holds an older framework schema than 0.14 left; run `xonava migrate apply --yes` with @xonava/adapters 0.14 first, then run this version again")
    }
    // The old chain created every table, whatever is selected now, so every domain it holds is recorded.
    const adopt = migrationsOf(shipped, FRAMEWORK_DOMAINS.filter((domain) => withQuotas || domain !== "quotas")).filter((id) => id.endsWith("/0001_baseline"))
    const left = pending.filter((id) => !adopt.includes(id))
    return { state: "adoptable", pending: left, unknown, applied, adopt, canApply: true, explanation: "the database holds the schema of 0.14; apply checks its tables, records their domains and leaves the data as it is" }
  }

  for (const domain of FRAMEWORK_DOMAINS) {
    const ids = migrationsOf(shipped, [domain])
    const first = ids.findIndex((id) => !have.has(id))
    const recorded = have.has(domain) || ids.some((id) => have.has(id))
    if (!recorded) continue
    const problem = !have.has(domain) ? `${domain} has recorded migrations but is not recorded itself`
      : first !== -1 && ids.slice(first).some((id) => have.has(id)) ? `${ids[first]!} is not recorded although a later migration is`
      : FRAMEWORK_DOMAIN_DEPENDENCIES[domain].find((needed) => migrationsOf(shipped, [needed]).some((id) => !have.has(id)) && !have.has(needed)) !== undefined ? `${domain} is recorded without a domain it needs (${FRAMEWORK_DOMAIN_DEPENDENCIES[domain].join(", ")})`
      : undefined
    if (problem !== undefined) return refuse("inconsistent", "SCHEMA_INCONSISTENT", `${problem}; the migrations were not applied in order, so nothing is guessed: repair the records or the schema by hand`)
  }

  const selected = new Set(domains)
  const strangers = input.tables.filter((table) => {
    const domain = input.tableDomains.get(table)!
    return table !== FRAMEWORK_SCHEMA_VERSION_TABLE && selected.has(domain) && !have.has(domain)
  })
  if (strangers.length > 0) {
    const names = [...new Set(strangers.map((table) => input.tableDomains.get(table)!))]
    return managed
      ? refuse("conflict", "SCHEMA_TABLES_EXIST", `the tables ${strangers.join(", ")} exist, but the domains they belong to (${names.join(", ")}) are not recorded; rename or remove those tables, then add the domains with \`${addDomainsCommand(names)}\``)
      : refuse("unversioned", "SCHEMA_UNVERSIONED", `the tables ${strangers.join(", ")} exist but no record says which migrations created them; use an empty database or schema, or rename those tables if they are your own`)
  }
  if (!managed) return { state: "uninitialised", pending, unknown, applied, adopt: [], canApply: true }
  return { state: pending.length === 0 ? "current" : "pending", pending, unknown, applied, adopt: [], canApply: true }
}

/** The records of a set of migration ids: each domain's own name and the ids. */
export const recordsOf = (ids: readonly string[]): readonly string[] => [...new Set([...ids.map(domainOfMigration), ...ids])]
