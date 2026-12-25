import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/mysql2"
import { WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { createDrizzleMySqlGovernanceScrubber, mysqlGovernanceScrubTables, createDrizzleMySqlNotificationStore, createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore, DrizzleMySqlEntityRegistry, registerNotificationEntities } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineNotificationScenarios, mapNotificationOutboxRecord } from "../shared/notifications.js"

const DATABASE = uniqueMySqlDatabase("notifications")
const schema = createMySqlFrameworkSchema()

describe("MySQL notifications", () => {
  let pool: Pool
  let persistence: ReturnType<typeof createDrizzleMySqlPersistenceProvider>
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    await applyShippedMySqlMigrations(pool, ["notifications", "events", "webhooks"])
    await pool.query("CREATE TABLE notification_delivery_records (record_key VARCHAR(512) PRIMARY KEY, record JSON NULL, revision BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB")
    const registry = new DrizzleMySqlEntityRegistry().register(WEBHOOK_ENDPOINT_ENTITY as never, schema.webhookEndpoints, getTableColumns(schema.webhookEndpoints) as never)
    registerNotificationEntities(registry as never, schema as never)
    persistence = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry, outboxTable: schema.outbox, mapOutboxRecord: mapNotificationOutboxRecord, auditTable: schema.audit } as never)
  })
  afterAll(async () => { await pool?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool?.end() })
  defineNotificationScenarios({
    label: "mysql",
    store: () => createDrizzleMySqlNotificationStore(drizzle(pool) as never),
    transaction: () => ({ persistence, outboxSinkFactory: createDrizzleMySqlOutboxSinkFactory(schema.outbox, mapNotificationOutboxRecord) }),
    batch: () => persistence,
    delivery: () => createMySqlOutboxStore(pool, "notification_delivery_records"),
    scrubber: () => createDrizzleMySqlGovernanceScrubber(drizzle(pool) as never, mysqlGovernanceScrubTables(schema)),
    outboxRows: async (id) => (await pool.query<RowDataPacket[]>("SELECT id, payload FROM outbox WHERE aggregate_id = ?", [id]))[0] as { id: string; payload: unknown }[],
  })
})
