// --8<-- migrate
import { readdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Pool } from "pg"

// The framework's reference migrations ship inside @xonava/adapters, next to its compiled code.
const frameworkMigrations = join(dirname(createRequire(import.meta.url).resolve("@xonava/adapters")), "..", "migrations", "postgres")
const appMigrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")

async function sqlFiles(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort().map((name) => join(directory, name))
}

/**
 * Applies the framework's migrations, then the application's, in file order. Every statement is safe to re-run.
 * The shipped files are written against the schema `framework_test`; this application keeps everything in `schema`
 * (default `public`), which the connection's `search_path` must also name for the application's own table.
 */
export async function migrate(pool: Pool, schema = "public"): Promise<void> {
  for (const file of await sqlFiles(frameworkMigrations)) {
    await pool.query((await readFile(file, "utf8")).replaceAll("framework_test", schema))
  }
  for (const file of await sqlFiles(appMigrations)) await pool.query(await readFile(file, "utf8"))
}
// --8<-- end
