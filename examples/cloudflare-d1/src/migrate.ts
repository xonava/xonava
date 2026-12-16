// --8<-- migrate
import { readdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// The framework's reference migrations ship inside @xonava/adapters, next to its compiled code.
const frameworkMigrations = join(dirname(createRequire(import.meta.url).resolve("@xonava/adapters")), "..", "migrations", "d1")
const appMigrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")

async function sqlFiles(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort().map((name) => join(directory, name))
}

// D1 runs one statement per `exec`, and the migration files hold one statement per line.
const statements = (sql: string): string[] => sql.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))

// TEMPORARY workaround: it goes away when the framework's D1 migrations stop altering tables that a later file creates, and
// this whole file is replaced by `xonava migrate apply`.
// 0003, 0005 and 0007 alter the `jobs` and `schedules` tables, which 0010 creates later with those changes already in place.
const TABLE_NOT_YET_CREATED = /no such table: (main\.)?(jobs|schedules)/i

/** Applies the framework's migrations, then the application's, in file order. Every statement is safe to re-run. */
export async function migrate(db: D1Database): Promise<void> {
  for (const file of await sqlFiles(frameworkMigrations)) {
    for (const statement of statements(await readFile(file, "utf8"))) {
      try {
        await db.exec(statement)
      } catch (error) {
        if (!TABLE_NOT_YET_CREATED.test(String((error as Error).message) + String((error as { cause?: Error }).cause?.message ?? ""))) throw error
      }
    }
  }
  for (const file of await sqlFiles(appMigrations)) {
    for (const statement of statements(await readFile(file, "utf8"))) await db.exec(statement)
  }
}
// --8<-- end
