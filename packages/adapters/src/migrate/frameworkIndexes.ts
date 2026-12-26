import { D1_FRAMEWORK_MIGRATIONS } from "../drizzle-d1/schema/frameworkSchema"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../drizzle-mysql/schema/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "../drizzle-pg/schema/frameworkSchema"
import { migrationsOf, resolveFrameworkDomains } from "../drizzle-shared/frameworkDomains"
import { readShippedMigration, type MigrationDialect } from "./sources"

const SHIPPED: Readonly<Record<MigrationDialect, readonly string[]>> = { postgres: PG_FRAMEWORK_MIGRATIONS, mysql: MYSQL_FRAMEWORK_MIGRATIONS, d1: D1_FRAMEWORK_MIGRATIONS }

/**
 * Every index operation a migration file spells, in order: `CREATE INDEX name`, `ADD KEY|INDEX name`, an inline `KEY|INDEX name (` of a
 * `CREATE TABLE`, and `DROP INDEX name` (which cancels an earlier creation). Comment lines are dropped first.
 */
const OPERATION = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?`?(\w+)"?`?\s+ON\b|\bADD\s+(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`?(\w+)`?\s*\(|^\s*(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`?(\w+)`?\s*\(|\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:\w+\.)?"?`?(\w+)"?`?|\bDROP\s+KEY\s+`?(\w+)`?/gim

/** The table a `CREATE TABLE` or `ALTER TABLE` statement is about: the owner of the `KEY`s and `ADD KEY`s that follow it. */
const TABLE = /\b(?:CREATE|ALTER)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:["`]?\w+["`]?\.)?["`]?(\w+)/gi
/** The table after a `CREATE INDEX name`. */
const ON_TABLE = /\s+(?:["`]?\w+["`]?\.)?["`]?(\w+)/y

interface FrameworkIndex { readonly migration: string; readonly table: string | undefined }

/** The named indexes these shipped migrations leave in place. */
export function indexesOfMigrations(dialect: MigrationDialect, ids: readonly string[]): ReadonlyMap<string, FrameworkIndex> {
  const shipped = SHIPPED[dialect]
  const live = new Map<string, FrameworkIndex>()
  for (const id of ids) {
    const source = readShippedMigration(dialect, id, shipped).split("\n").filter((line) => !line.trim().startsWith("--")).join("\n")
    const tables = [...source.matchAll(TABLE)]
    for (const match of source.matchAll(OPERATION)) {
      const created = match[1] ?? match[2] ?? match[3]
      const dropped = match[4] ?? match[5]
      if (created !== undefined) {
        ON_TABLE.lastIndex = match.index + match[0].length
        const table = match[1] !== undefined ? ON_TABLE.exec(source)?.[1] : tables.filter((entry) => entry.index < match.index).at(-1)?.[1]
        live.set(created.toLowerCase(), { migration: id, table: table?.toLowerCase() })
      } else if (dropped !== undefined) live.delete(dropped.toLowerCase())
    }
  }
  return live
}

/** The named indexes of the selected domains (default: every domain), each with the migration that creates it. */
export function frameworkIndexNames(dialect: MigrationDialect, domains?: readonly string[]): ReadonlyMap<string, string> {
  return new Map([...indexesOfMigrations(dialect, migrationsOf(SHIPPED[dialect], resolveFrameworkDomains(domains)))].map(([name, index]) => [name, index.migration]))
}

/** The table each of those indexes is on, so a catalog can be asked in the schema that table is in. */
export function frameworkIndexTables(dialect: MigrationDialect, domains?: readonly string[]): ReadonlyMap<string, string> {
  return new Map([...indexesOfMigrations(dialect, migrationsOf(SHIPPED[dialect], resolveFrameworkDomains(domains)))].flatMap(([name, index]) => (index.table === undefined ? [] : [[name, index.table] as const])))
}
