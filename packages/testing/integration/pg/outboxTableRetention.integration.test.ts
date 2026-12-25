import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { PgAtomicRecordBackend, createDrizzlePgOutboxStore, createDrizzlePgOutboxTableRetention } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"

const SCHEMA = "df_outbox_retention"
// The table is the shipped one: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { outboxEvents: outbox } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL outbox table retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const delivery = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["events"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineOutboxTableRetentionScenarios({
    label: "postgres",
    retention: createDrizzlePgOutboxTableRetention(drizzle(pool) as never, outbox, { delivery }),
    delivery,
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox_events, ${SCHEMA}.outbox_delivery_records`) },
    insert: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.outbox_events (id, idempotency_scope, idempotency_key, event_fingerprint, event_type, event_version, aggregate_type, aggregate_id, payload, occurred_at, created_at) VALUES ($1, $2, $1, 'fp', 'e.created', 1, 'item', $1, '{}', now(), now() - ($3 * interval '1 millisecond'))`, [id, OUTBOX_RETENTION_SCOPE, ageMs]) },
    ids: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.outbox_events ORDER BY id`)).rows.map((row: { id: string }) => row.id),
  })
})
