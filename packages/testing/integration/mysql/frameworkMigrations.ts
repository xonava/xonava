import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { mysqlCertificationUrl } from "./database.js"

export { applyShippedMySqlMigrations, mysqlMigrationStatements } from "../../fixtures/mysql/bootstrap.js"

/** A pool on another database of the test server. */
export function mysqlPoolFor(database: string): Pool {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${database}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 2 })
}
