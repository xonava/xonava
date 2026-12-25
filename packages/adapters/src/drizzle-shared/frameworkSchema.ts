import { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, frameworkSchemaCheckKey } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { addDomainsCommand, domainOfMigration, FRAMEWORK_DOMAINS, FRAMEWORK_TABLE_DOMAINS, migrationsOf, type FrameworkDatabase, type FrameworkDomain } from "./frameworkDomains"

/** Default name of the table that records the applied reference migrations (one row per migration id). */
export const FRAMEWORK_SCHEMA_VERSION_TABLE = "xonava_schema_version"

/** Legacy readiness key of the framework schema version startup check (per datasource keys are preferred; see `datasourceKey`). */
export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY }

/** Identifiers accepted for framework table and schema names: an ASCII word of at most 63 characters (the PostgreSQL limit). */
const FRAMEWORK_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Validates a framework table or schema identifier. The rejected value is never echoed. */
export function frameworkIdentifier(database: string, value: unknown, label: string): string {
  if (typeof value !== "string" || !FRAMEWORK_IDENTIFIER.test(value)) throw new ConfigurationError(`Unsafe ${database} ${label}: it is interpolated into SQL, so it must be a plain identifier of at most 63 characters. Fix: use a ${label} of letters, digits and underscores that does not start with a digit.`)
  return value
}

/** Merges per-table name overrides into the defaults, rejecting unknown keys and unsafe names. */
export function resolveFrameworkTableNames<TKey extends string>(database: string, defaults: Readonly<Record<TKey, string>>, overrides: unknown): Readonly<Record<TKey, string>> {
  if (overrides === undefined) return defaults
  if (overrides === null || typeof overrides !== "object") throw new ConfigurationError(`${database} framework table overrides must be an object`)
  for (const key of Object.keys(overrides)) if (!Object.hasOwn(defaults, key)) throw new ConfigurationError(`Unknown ${database} framework table "${key.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64)}" names no framework table of this store. Fix: override only the table keys the store defines, or remove the entry.`)
  const tables = {} as Record<TKey, string>
  for (const key of Object.keys(defaults) as TKey[]) {
    const override = (overrides as Partial<Record<TKey, unknown>>)[key]
    tables[key] = frameworkIdentifier(database, override === undefined ? defaults[key] : override, "table name")
  }
  return Object.freeze(tables)
}

/** Options shared by the per-dialect `assert*FrameworkSchemaVersion` helpers. */
export interface FrameworkSchemaVersionOptions {
  /** Name of the schema version table (default `xonava_schema_version`). */
  readonly table?: string
  /**
   * The domains this application uses (default: every domain). The domains they need are checked too. Name the ones given to
   * `xonava migrate`; the tables of any other domain are not looked at.
   */
  readonly domains?: readonly FrameworkDomain[]
  /**
   * Also compare the live catalog with the shipped Drizzle schema of the dialect: every framework table and column must exist with
   * the same type, nullability and primary key. Off by default (one more catalog query, and a database may legitimately differ by
   * extra columns, which are never reported). Differences are reported by table and column name only.
   */
  readonly columns?: boolean
  /**
   * The datasource this check covers. The check then satisfies `framework-schema-version:<datasourceKey>` in readiness and no other
   * datasource. Without it the check carries the bare `framework-schema-version` key, which satisfies no readiness requirement.
   */
  readonly datasourceKey?: string
}

/** The readiness key of a schema check: per datasource when named, otherwise the bare prefix (which satisfies nothing). */
export function schemaCheckKey(datasourceKey: string | undefined): string {
  return datasourceKey === undefined ? FRAMEWORK_SCHEMA_VERSION_CHECK_KEY : frameworkSchemaCheckKey(datasourceKey)
}

/** The Drizzle tables of a dialect's schema that belong to `domains`; `names` are the shipped table names by the same keys. */
export const tablesOfDomains = <T>(database: FrameworkDatabase, tables: Readonly<Record<string, T>>, names: Readonly<Record<string, string>>, domains: readonly FrameworkDomain[]): T[] =>
  Object.entries(tables).filter(([key]) => domains.includes(FRAMEWORK_TABLE_DOMAINS[database].get(names[key]!)!)).map(([, table]) => table)

/**
 * Throws a ConfigurationError naming the domains whose migrations are not recorded, and the command that adds them. `recorded` is null
 * when the schema version table does not exist.
 */
export function assertDomainsApplied(database: string, table: string, shipped: readonly string[], domains: readonly FrameworkDomain[], recorded: readonly string[] | null): void {
  const have = new Set(recorded ?? [])
  const missing = migrationsOf(shipped, domains).filter((id) => !have.has(id))
  if (missing.length === 0) return
  const names = [...new Set(missing.map(domainOfMigration))]
// The full set is what the command applies without a selection.
  const command = domains.length === FRAMEWORK_DOMAINS.length ? "xonava migrate apply --yes" : addDomainsCommand(names)
  if (recorded === null) throw new ConfigurationError(`${database} framework schema version table ${table} is missing, so this database holds no framework schema (needed: ${names.join(", ")}). Fix: run \`${command}\`, or name in \`domains\` only the domains this application uses.`)
  throw new ConfigurationError(`${database} framework schema is missing the domains ${names.join(", ")} (not recorded in ${table}: ${missing.join(", ")}). Fix: run \`${command}\`, or name in \`domains\` only the domains this application uses.`)
}

/**
 * Runs a schema check for a datasource and, when it has a key, names that key in a ConfigurationError it throws (the message still
 * lists names only, never values), so a failing startup check or guard says which datasource is behind. Other errors pass through.
 */
export async function runNamedSchemaCheck(datasourceKey: string | undefined, run: () => Promise<void>): Promise<void> {
  try { await run() } catch (error) {
    if (datasourceKey !== undefined && error instanceof ConfigurationError) {
      // Re-state the failure with the datasource named, keeping the fix the check itself gave.
      const [, what = error.message, fix = "apply the reference migrations, or correct the datasource configuration"] = /^([^]*?)\.?\s*Fix: ([^]*?)\.?\s*$/.exec(error.message) ?? []
      throw new ConfigurationError(`framework schema check failed for datasource ${datasourceKey}: ${what}. Fix: for datasource ${datasourceKey}, ${fix}.`)
    }
    throw error
  }
}
