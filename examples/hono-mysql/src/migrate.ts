// --8<-- migrate
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createMySqlSchemaMigrator } from "@xonava/adapters/migrate"
import type { Pool } from "mysql2/promise"

const appMigrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")

// The framework domains this application uses; the tables they need come with them. Add a name when you start to use one, such as "jobs".
const domains = ["idempotency"] as const

// MySQL runs one statement per query unless the connection allows several, so the migration files hold one statement per line.
const statements = (sql: string): string[] => sql.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))

/**
 * Applies the framework's own migrations with its migrator (the same one `xonava migrate apply` runs), then this
 * application's. The migrator takes a named lock, applies only what these domains are missing and never touches your tables.
 * The pool's database (the one named in its URL) holds everything.
 */
export async function migrate(pool: Pool): Promise<void> {
  const result = await createMySqlSchemaMigrator({ pool, domains }).apply()
  if (result.failed !== undefined) throw new Error(`framework migration ${result.failed.id} failed: ${result.failed.message}`)
  if (!result.applied && result.remaining.length > 0) throw new Error(`framework schema not applied: ${result.reason ?? "refused"}`)
  const files = (await readdir(appMigrations)).filter((name) => name.endsWith(".sql")).sort()
  for (const file of files) {
    for (const statement of statements(await readFile(join(appMigrations, file), "utf8"))) await pool.query(statement)
  }
}
// --8<-- end
