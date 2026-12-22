import { D1_FRAMEWORK_MIGRATIONS } from "../drizzle-d1/schema/frameworkSchema"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../drizzle-mysql/schema/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "../drizzle-pg/schema/frameworkSchema"
import { readShippedMigration, type MigrationDialect } from "./sources"

const SHIPPED: Readonly<Record<MigrationDialect, readonly string[]>> = { postgres: PG_FRAMEWORK_MIGRATIONS, mysql: MYSQL_FRAMEWORK_MIGRATIONS, d1: D1_FRAMEWORK_MIGRATIONS }

/**
 * Every index operation a migration file spells, in order: `CREATE INDEX name`, `ADD KEY|INDEX name`, an inline `KEY|INDEX name (` of a
 * `CREATE TABLE`, and `DROP INDEX name` (which cancels an earlier creation). Comment lines are dropped first.
 */
const OPERATION = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?`?(\w+)"?`?\s+ON\b|\bADD\s+(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`?(\w+)`?\s*\(|^\s*(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`?(\w+)`?\s*\(|\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:\w+\.)?"?`?(\w+)"?`?|\bDROP\s+KEY\s+`?(\w+)`?/gim

/** The named indexes the shipped migrations leave in place for one dialect, each with the migration that creates it. */
export function frameworkIndexNames(dialect: MigrationDialect): ReadonlyMap<string, string> {
  const shipped = SHIPPED[dialect]
  const live = new Map<string, string>()
  for (const id of shipped) {
    const source = readShippedMigration(dialect, id, shipped).split("\n").filter((line) => !line.trim().startsWith("--")).join("\n")
    for (const match of source.matchAll(OPERATION)) {
      const created = match[1] ?? match[2] ?? match[3]
      const dropped = match[4] ?? match[5]
      if (created !== undefined) live.set(created.toLowerCase(), id)
      else if (dropped !== undefined) live.delete(dropped.toLowerCase())
    }
  }
  return live
}
