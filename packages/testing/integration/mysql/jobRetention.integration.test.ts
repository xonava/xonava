import { readFile } from "node:fs/promises"
import { governanceTablesStatements } from "../shared/governanceTables.js"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlJobProgressStore, DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, applyMySqlJobClaimOrderMigration } from "../../fixtures/mysql/bootstrap.js"
import { defineJobRetentionScenarios } from "../shared/jobRetention.js"

const DATABASE = uniqueMySqlDatabase("job_retention")

function databaseUrl(): string {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  return url.toString()
}

describe("MySQL job retention", () => {
  const pool: Pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 8 })
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/mysql/migrations/0001_framework.sql"), "utf8")
    for (const statement of source.split(";").map((value) => value.trim()).filter(Boolean)) {
      if (/^CREATE TABLE (?:IF NOT EXISTS )?(jobs|job_executions|job_progress)\b/.test(statement)) await pool.query(statement)
    }
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlJobClaimOrderMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
    for (const statement of await governanceTablesStatements("mysql")) await pool.query(statement)
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })
  defineJobRetentionScenarios({
    label: "mysql",
    store: new DrizzleMySqlJobStore(pool, { executionHistory: "required" }),
    progress: new DrizzleMySqlJobProgressStore(pool),
    reset: async () => { await pool.query("DELETE FROM job_progress"); await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs") },
    age: async (id) => { await pool.query("UPDATE jobs SET completed_at = UTC_TIMESTAMP(3) - INTERVAL 3 DAY WHERE id = ? AND completed_at IS NOT NULL", [id]) },
    executionCount: async (id) => Number(((await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM job_executions WHERE job_id = ?", [id]))[0][0] as { n: number }).n),
    progressJobs: async () => ((await pool.query<RowDataPacket[]>("SELECT job_id FROM job_progress ORDER BY job_id"))[0] as { job_id: string }[]).map((row) => row.job_id),
  })
})
