import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlAuditRetention } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"
import { defineAuditRetentionScenarios } from "../shared/auditRetention.js"

const audit = mysqlTable("df_audit_retention", { id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull(), action: varchar("action", { length: 100 }).notNull() })

describe("MySQL audit retention", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 8, timezone: "Z" })
  beforeAll(async () => {
    await pool.query("DROP TABLE IF EXISTS df_audit_retention")
    await pool.query("CREATE TABLE df_audit_retention (id VARCHAR(100) PRIMARY KEY, created_at DATETIME(3) NOT NULL, action VARCHAR(100) NOT NULL) ENGINE=InnoDB")
  })
  afterAll(async () => { await pool.query("DROP TABLE IF EXISTS df_audit_retention"); await pool.end() })
  defineAuditRetentionScenarios({
    label: "mysql",
    retention: createDrizzleMySqlAuditRetention(drizzle(pool) as never, audit),
    reset: async () => { await pool.query("DELETE FROM df_audit_retention") },
    insert: async (id, ageMs) => { await pool.query("INSERT INTO df_audit_retention (id, created_at, action) VALUES (?, TIMESTAMPADD(MICROSECOND, ? * -1000, CURRENT_TIMESTAMP(3)), 'update')", [id, ageMs]) },
    ids: async () => ((await pool.query("SELECT id FROM df_audit_retention ORDER BY id"))[0] as { id: string }[]).map((row) => row.id),
  })
})
