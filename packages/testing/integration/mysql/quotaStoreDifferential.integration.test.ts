import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlQuotaStore, mysqlQuotaSchemaSql } from "@xonava/adapters/drizzle-mysql"
import { runQuotaStoreContractTests } from "../../src/index.js"
import { bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { defineQuotaDifferential, type QuotaDifferentialDriver } from "../shared/quotaStoreDifferential.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"

const DATABASE = uniqueMySqlDatabase("quota")
const RENAMED = { tables: { quotaWindows: "own_windows", quotaReceipts: "own_receipts" }, database: DATABASE }

describe("MySQL quota store", () => {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  // The pool connects lazily; the database is created in beforeAll before the first query. The session time zone must not matter.
  const pool: Pool = mysql.createPool({ uri: url.toString(), connectionLimit: 16 })
  pool.on("connection", (connection) => { (connection as unknown as { query(sql: string): void }).query("SET time_zone = '+05:30'") })
  const store = new DrizzleMySqlQuotaStore(pool)
  const rows = async (sql: string) => (await pool.query(sql))[0] as Record<string, unknown>[]
  const driver: QuotaDifferentialDriver = {
    label: "mysql", store,
    reset: async () => { await pool.query("DELETE FROM quota_windows"); await pool.query("DELETE FROM quota_receipts") },
    windows: () => rows("SELECT bucket, used, reset_at_ms FROM quota_windows"),
    receipts: () => rows("SELECT receipt_key, released FROM quota_receipts"),
    nowMs: async () => Math.floor(Number((await rows("SELECT TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3)) AS us"))[0]!.us) / 1000),
  }
  const admin = async (sql: string) => { const connection = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 }); try { await connection.query(sql) } finally { await connection.end() } }
  beforeAll(async () => {
    await admin(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin(`CREATE DATABASE \`${DATABASE}\``)
    await bootstrapMySqlFixture(pool)
    for (const statement of mysqlQuotaSchemaSql(RENAMED)) await pool.query(statement)
  })
  afterAll(async () => { await pool.end(); await admin(`DROP DATABASE IF EXISTS \`${DATABASE}\``) })

  runQuotaStoreContractTests({ name: "mysql", create: () => store, parallel: 120 })
  runQuotaStoreContractTests({ name: "mysql with renamed tables", create: () => new DrizzleMySqlQuotaStore(pool, RENAMED), parallel: 24 })
  defineQuotaDifferential(driver)
})
