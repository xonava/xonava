import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolveFrameworkDomains, type FrameworkDomain } from "@xonava/adapters/migrate"

export interface MigrationFile {
  /** The migration id, such as `jobs/0001_baseline`. */
  readonly name: string
  readonly sql: string
}

const root = fileURLToPath(new URL("../../adapters/migrations/", import.meta.url))

/** The files `@xonava/adapters/migrations/<database>/` ships for these domains and the ones they need (default: all), in the order they are applied. */
export async function readShippedMigrations(database: "postgres" | "mysql" | "d1", domains?: readonly FrameworkDomain[]): Promise<readonly MigrationFile[]> {
  const files: MigrationFile[] = []
  for (const domain of resolveFrameworkDomains(domains)) {
    const names = (await readdir(`${root}${database}/${domain}`)).filter((name) => name.endsWith(".sql")).sort()
    for (const name of names) files.push({ name: `${domain}/${name.slice(0, -4)}`, sql: await readFile(`${root}${database}/${domain}/${name}`, "utf8") })
  }
  return files
}

/** The SQL of the tables only the suites use (`fixtures/<database>/suite-tables.sql`). `@xonava/adapters` does not ship them. */
export const readSuiteTables = (database: "postgres" | "mysql" | "d1"): Promise<string> => readFile(fileURLToPath(new URL(`./${database}/suite-tables.sql`, import.meta.url)), "utf8")
