import mysql from "mysql2/promise"
import type { RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlOutboxTableRetention, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"

const outbox = mysqlTable("df_outbox_retention", { id: varchar("id", { length: 100 }).primaryKey(), idempotencyScope: varchar("idempotency_scope", { length: 255 }).notNull(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull() })

describe("MySQL outbox table retention", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 8 })
  const delivery = createMySqlOutboxStore(pool, "df_outbox_retention_records")
  beforeAll(async () => {
    for (const table of ["df_outbox_retention", "df_outbox_retention_records"]) await pool.query(`DROP TABLE IF EXISTS ${table}`)
    await pool.query("CREATE TABLE df_outbox_retention (id VARCHAR(100) PRIMARY KEY, idempotency_scope VARCHAR(255) NOT NULL, created_at DATETIME(3) NOT NULL) ENGINE=InnoDB")
    await pool.query("CREATE TABLE df_outbox_retention_records (record_key VARCHAR(512) PRIMARY KEY, record JSON NULL, revision BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB")
  })
  afterAll(async () => { for (const table of ["df_outbox_retention", "df_outbox_retention_records"]) await pool.query(`DROP TABLE IF EXISTS ${table}`); await pool.end() })
  defineOutboxTableRetentionScenarios({
    label: "mysql",
    retention: createDrizzleMySqlOutboxTableRetention(drizzle(pool) as never, outbox, { delivery }),
    delivery,
    reset: async () => { await pool.query("DELETE FROM df_outbox_retention"); await pool.query("DELETE FROM df_outbox_retention_records") },
    insert: async (id, ageMs) => { await pool.query("INSERT INTO df_outbox_retention (id, idempotency_scope, created_at) VALUES (?, ?, TIMESTAMPADD(MICROSECOND, ? * -1000, CURRENT_TIMESTAMP(3)))", [id, OUTBOX_RETENTION_SCOPE, ageMs]) },
    ids: async () => ((await pool.query<RowDataPacket[]>("SELECT id FROM df_outbox_retention ORDER BY id"))[0] as { id: string }[]).map((row) => row.id),
  })
})
