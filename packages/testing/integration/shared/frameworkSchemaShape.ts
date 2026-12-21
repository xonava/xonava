import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect } from "vitest"

/**
 * The normalized shape of one table, read either from a database catalog (after applying the shipped reference migrations) or
 * from a Drizzle table definition. The framework schema equivalence tests build both and compare them with `toEqual`.
 *
 * Tables, columns, types, nullability and primary keys are NOT part of the shape: the shipped column comparison
 * (`assert*FrameworkSchemaColumns`, `drizzle-shared/frameworkColumns.ts`) is the single implementation of that part, and the tests
 * call it. The shape holds only what that comparison does not cover: defaults, generated columns, identities, collations,
 * unique constraints, indexes, checks and foreign keys.
 */
export interface TableShape {
  readonly columns: Record<string, ColumnShape>
  /** Unique constraints and unique indexes other than the primary key, by name. */
  readonly uniques: Record<string, readonly string[]>
  /** Non-unique indexes by name: columns, and the partial-index predicate (normalized) or null. */
  readonly indexes: Record<string, { readonly columns: readonly string[]; readonly where: string | null }>
  /** CHECK constraints by name (normalized expression). D1 keeps no check names, so its keys are the normalized expressions. */
  readonly checks: Record<string, string>
  /** Foreign keys as `columns -> table(columns) on delete <action>`, by name (D1: by that description). */
  readonly foreignKeys: Record<string, string>
}

export interface ColumnShape {
  readonly default: string | null
  /** Normalized expression and storage of a generated column, or null. */
  readonly generated: string | null
  /** Identity (`always` / `by default`) or `auto_increment`, or null. */
  readonly identity: string | null
  /** MySQL only: the column collation (null for non-string columns). */
  readonly collation?: string | null
}

/**
 * Normalizes a SQL expression as the catalogs print it and as the Drizzle definitions spell it: lower case, without quotes around
 * identifiers, character-set introducers (`_latin1'x'`), escape backslashes, parentheses and whitespace.
 */
export function normalizeSqlExpression(value: string): string {
  return value.toLowerCase().replace(/\\/g, "").replace(/::text/g, "").replace(/_[a-z0-9]+'/g, "'").replace(/[`"()\s]/g, "")
}

const migrationsRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../adapters/migrations")

/** The reference migrations shipped in `@xonava/adapters/migrations/<database>/`, in file order, with their text. */
export async function readShippedMigrations(database: "postgres" | "mysql" | "d1"): Promise<{ readonly name: string; readonly sql: string }[]> {
  const directory = join(migrationsRoot, database)
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(directory, name), "utf8") })))
}

/** Asserts the catalog and the Drizzle schema hold the same tables and that every table has the same shape, table by table. */
export function expectSameTables(catalog: Record<string, TableShape>, drizzle: Record<string, TableShape>): void {
  expect(Object.keys(catalog).sort()).toEqual(Object.keys(drizzle).sort())
  for (const name of Object.keys(drizzle)) expect({ table: name, ...catalog[name] }).toEqual({ table: name, ...drizzle[name] })
}

/** Sorted-key copy, so the diff of two shapes lists entries in the same order. */
export function sortedRecord<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)))
}
