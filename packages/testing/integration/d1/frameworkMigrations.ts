import type { Miniflare } from "miniflare"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

type D1Database = Awaited<ReturnType<Miniflare["getD1Database"]>>

/** The statements of one reference file, one per line, without comments. */
export const d1MigrationStatements = (source: string): string[] => source.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))

/**
 * Applies the shipped files numbered after `after` and up to `upTo` statement by statement (D1 exec is one statement per line). The
 * statements on the deployment-owned `jobs` and `schedules` tables (0003, 0005, 0007) fail with "no such table" here, as in the
 * fixture bootstrap; they are the only ones skipped.
 */
export async function applyShippedD1Migrations(db: D1Database, upTo = Number.POSITIVE_INFINITY, after = 0): Promise<string[]> {
  const skipped: string[] = []
  for (const migration of await readShippedMigrations("d1")) {
    const number = Number.parseInt(migration.name, 10)
    if (number > upTo || number <= after) continue
    for (const statement of d1MigrationStatements(migration.sql)) {
      try { await db.exec(statement) } catch (error) {
        if (!/no such table: main\.(jobs|schedules)|no such table: (jobs|schedules)/i.test(String((error as Error).message) + String((error as { cause?: Error }).cause?.message ?? ""))) throw error
        skipped.push(statement)
      }
    }
  }
  return skipped
}
