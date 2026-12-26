import type { Pool } from "mysql2/promise"
import type { FrameworkDomain } from "@xonava/adapters/migrate"
import { readShippedMigrations, readSuiteTables } from "../domainFiles.js"

/** The statements of one file, without comments (the files hold no `;` inside a statement). */
export const mysqlMigrationStatements = (source: string): string[] =>
  source.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").split(";").map((value) => value.trim()).filter((value) => value !== "")

/** Applies the shipped files of these domains (default: all), statement by statement. Safe to re-run. */
export async function applyShippedMySqlMigrations(pool: Pick<Pool, "query">, domains?: readonly FrameworkDomain[]): Promise<void> {
  for (const file of await readShippedMigrations("mysql", domains)) for (const statement of mysqlMigrationStatements(file.sql)) await pool.query(statement)
}

/** Creates the tables only the suites use. */
export async function applyMySqlSuiteTables(pool: Pick<Pool, "query">): Promise<void> {
  for (const statement of mysqlMigrationStatements(await readSuiteTables("mysql"))) await pool.query(statement)
}

/** Creates the shared fixture tables. The tables most suites write to are created anew, so every run starts with them empty. */
export async function bootstrapMySqlFixture(pool: Pool): Promise<void> {
  for (const table of ["audit", "outbox", "idempotency", "job_progress", "job_executions", "jobs", "schedules"]) await pool.query(`DROP TABLE IF EXISTS ${table}`)
  await applyShippedMySqlMigrations(pool)
  await applyMySqlSuiteTables(pool)
}
