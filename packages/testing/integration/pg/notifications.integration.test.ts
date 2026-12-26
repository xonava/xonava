import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { getTableColumns } from "drizzle-orm"
import { createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, createDrizzlePgGovernanceScrubber, pgGovernanceScrubTables, createDrizzlePgNotificationStore, createDrizzlePgOutboxStore, DrizzleEntityRegistry, PgAtomicRecordBackend, registerNotificationEntities } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineNotificationScenarios, mapNotificationOutboxRecord } from "../shared/notifications.js"

const SCHEMA = "df_notifications"
const schema = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL notifications", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const db = drizzle(pool) as never
  const registry = new DrizzleEntityRegistry().register(WEBHOOK_ENDPOINT_ENTITY as never, schema.webhookEndpoints, getTableColumns(schema.webhookEndpoints) as never)
  registerNotificationEntities(registry as never, schema as never)
  const persistence = createDrizzlePersistenceProvider({ db, registry, outboxTable: schema.outboxEvents, mapOutboxRecord: mapNotificationOutboxRecord, auditTable: schema.auditRecords } as never)
  const delivery = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["notifications", "events", "webhooks"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineNotificationScenarios({
    label: "postgres",
    store: () => createDrizzlePgNotificationStore(db, schema),
    transaction: () => ({ persistence, outboxSinkFactory: createDrizzleOutboxSinkFactory(schema.outboxEvents, mapNotificationOutboxRecord) }),
    batch: () => persistence,
    delivery: () => delivery,
    scrubber: () => createDrizzlePgGovernanceScrubber(db, pgGovernanceScrubTables(schema)),
    outboxRows: async (id) => (await pool.query(`SELECT id, payload FROM ${SCHEMA}.outbox_events WHERE aggregate_id = $1`, [id])).rows,
  })
})
