// --8<-- migrate
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createPgSchemaMigrator } from "@xonava/adapters/migrate"
import type { Pool } from "pg"

const appMigrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")

// The framework domains this application uses; the tables they need come with them. Add a name when you start to use one, such as "jobs".
const domains = ["idempotency"] as const

/**
 * Applies the framework's own migrations with its migrator (the same one `xonava migrate apply` runs), then this
 * application's. The migrator takes a lock, applies only what these domains are missing and never touches your tables.
 * `schema` is where everything lives (default `public`); the connection's `search_path` must name it for the application's table.
 */
export async function migrate(pool: Pool, schema = "public"): Promise<void> {
  const result = await createPgSchemaMigrator({ pool, schema, domains }).apply()
  if (result.failed !== undefined) throw new Error(`framework migration ${result.failed.id} failed: ${result.failed.message}`)
  if (!result.applied && result.remaining.length > 0) throw new Error(`framework schema not applied: ${result.reason ?? "refused"}`)
  const files = (await readdir(appMigrations)).filter((name) => name.endsWith(".sql")).sort()
  for (const file of files) await pool.query(await readFile(join(appMigrations, file), "utf8"))
}
// --8<-- end
