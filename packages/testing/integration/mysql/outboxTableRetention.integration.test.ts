import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlOutboxTableRetention, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"

const DATABASE = uniqueMySqlDatabase("outbox_retention")
// The table is the shipped one: the reference migrations applied to a database of its own, mapped with the adapter's Drizzle schema.
const { outbox } = createMySqlFrameworkSchema()

describe("MySQL outbox table retention", () => {
  let pool: Pool
  let delivery: ReturnType<typeof createMySqlOutboxStore>
  let retention: ReturnType<typeof createDrizzleMySqlOutboxTableRetention>
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    await applyShippedMySqlMigrations(pool, ["events"])
    delivery = createMySqlOutboxStore(pool, "df_outbox_retention_records")
    await pool.query("CREATE TABLE df_outbox_retention_records (record_key VARCHAR(512) PRIMARY KEY, record JSON NULL, revision BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB")
    retention = createDrizzleMySqlOutboxTableRetention(drizzle(pool) as never, outbox, { delivery })
  })
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })
  defineOutboxTableRetentionScenarios({
    label: "mysql",
    retention: new Proxy({} as typeof retention, { get: (_target, property) => (...args: unknown[]) => ((retention as never)[property as never] as (...a: unknown[]) => unknown).apply(retention, args) }),
    delivery: new Proxy({} as typeof delivery, { get: (_target, property) => (...args: unknown[]) => ((delivery as never)[property as never] as (...a: unknown[]) => unknown).apply(delivery, args) }),
    reset: async () => { await pool.query("DELETE FROM outbox"); await pool.query("DELETE FROM df_outbox_retention_records") },
    insert: async (id, ageMs) => {
      await pool.query("INSERT INTO outbox (id, idempotency_scope, idempotency_key, event_fingerprint, event_type, event_version, aggregate_type, aggregate_id, payload, occurred_at, created_at) VALUES (?, ?, ?, 'fp', 'e.created', 1, 'item', ?, '{}', UTC_TIMESTAMP(3), TIMESTAMPADD(MICROSECOND, ? * -1000, UTC_TIMESTAMP(3)))", [id, OUTBOX_RETENTION_SCOPE, id, id, ageMs])
    },
    ids: async () => ((await pool.query<RowDataPacket[]>("SELECT id FROM outbox ORDER BY id"))[0] as { id: string }[]).map((row) => row.id),
  })
})
