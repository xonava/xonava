import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"
import { mysqlCertificationUrl } from "./database.js"

/** The statements of one reference file, without comments (the files hold no `;` inside a statement). */
export const mysqlMigrationStatements = (source: string): string[] => source.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").split(";").map((value) => value.trim()).filter(Boolean)

/** A pool on another database of the test server. */
export function mysqlPoolFor(database: string): Pool {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${database}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 2 })
}

/** Applies the shipped files numbered up to `upTo` to a fresh database. Every statement runs once, as on a new deployment. */
export async function applyShippedMySqlMigrations(pool: Pool, upTo = Number.POSITIVE_INFINITY): Promise<void> {
  for (const migration of await readShippedMigrations("mysql")) if (Number.parseInt(migration.name, 10) <= upTo) for (const statement of mysqlMigrationStatements(migration.sql)) await pool.query(statement)
}
