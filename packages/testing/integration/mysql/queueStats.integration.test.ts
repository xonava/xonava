import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe, it } from "vitest"
import { DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { applyShippedMySqlMigrations } from "./frameworkMigrations.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { assertQueueStatsCountsDueRetries } from "../shared/queueStats.js"

const DATABASE = uniqueMySqlDatabase("queue_stats")

describe("MySQL job queue statistics", () => {
  let admin: Pool
  let pool: Pool
  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    const url = new URL(mysqlCertificationUrl())
    url.pathname = `/${DATABASE}`
    pool = mysql.createPool({ uri: url.toString(), connectionLimit: 4 })
    await applyShippedMySqlMigrations(pool, ["jobs", "events"])
  })
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin?.end() })

  it("counts due retries, keeps tenant reach and stops at the limit", async () => {
    await assertQueueStatsCountsDueRetries(new DrizzleMySqlJobStore(pool), "stats-mysql")
  })
})
