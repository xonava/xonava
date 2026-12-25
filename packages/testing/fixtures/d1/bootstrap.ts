import type { FrameworkDomain } from "@xonava/adapters/migrate"
import { readShippedMigrations } from "../domainFiles.js"
import type { D1FixtureDatabase } from "./schema.js"

/** The statements of one file, one per line (the D1 `exec` contract), without comments. */
export const d1MigrationStatements = (source: string): string[] => source.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))

/** Applies the shipped files of these domains (default: all), statement by statement. Safe to re-run. */
export async function applyShippedD1Migrations(database: D1FixtureDatabase, domains?: readonly FrameworkDomain[]): Promise<void> {
  for (const file of await readShippedMigrations("d1", domains)) for (const statement of d1MigrationStatements(file.sql)) await database.exec(statement)
}

export async function bootstrapD1Fixture(database: D1FixtureDatabase): Promise<void> { await applyShippedD1Migrations(database) }
