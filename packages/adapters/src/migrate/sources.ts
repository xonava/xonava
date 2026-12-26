import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ConfigurationError } from "@xonava/core/domain"

export type MigrationDialect = "postgres" | "mysql" | "d1"

const ID = /^[a-z][a-z-]*\/\d{4}_[a-z0-9_]+$/

/** Reads one shipped reference migration (`migrations/<dialect>/<domain>/<file>.sql` of the package). The id must be one the build ships; it is never a path. */
export function readShippedMigration(dialect: MigrationDialect, id: string, shipped: readonly string[]): string {
  if (!ID.test(id) || !shipped.includes(id)) throw new ConfigurationError(`Unknown ${dialect} framework migration "${id.replace(/[^A-Za-z0-9_/-]/g, "").slice(0, 64)}", which this build does not ship. Fix: use one of the migration ids the build ships (see the package migrations directory).`)
  const url = new URL(`../../migrations/${dialect}/${id}.sql`, import.meta.url)
  try { return readFileSync(fileURLToPath(url), "utf8") } catch (error) { throw new ConfigurationError(`The shipped ${dialect} migration ${id} cannot be read, so the package installation is incomplete. Fix: reinstall @xonava/adapters.`, error) }
}

/** Drops comment lines and splits on `;` outside single-quoted strings (MySQL files: statements end with `;`, no triggers or procedures). */
export function mysqlStatements(source: string): string[] {
  const text = source.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n")
  const out: string[] = []
  let current = ""
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "'" ) quoted = !quoted
    if (ch === ";" && !quoted) { if (current.trim() !== "") out.push(current.trim()); current = "" } else current += ch
  }
  if (current.trim() !== "") out.push(current.trim())
  return out
}

/** D1 files hold one statement per line (D1 `exec`); comment lines and blank lines are dropped. */
export function d1Statements(source: string): string[] {
  return source.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))
}

/** A failure message safe to print: one line, bounded, no driver detail beyond the message. */
export function failureMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return (text.split("\n")[0] ?? "").slice(0, 300)
}
