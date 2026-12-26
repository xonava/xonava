import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { mapNestedOutboxRecord } from "../shared/nestedDurableEffects.js"
import { defineOutboxAppendManyScenarios } from "../shared/outboxAppendMany.js"

const SCHEMA = "df_outbox_append_many"
const { outboxEvents: outbox } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL outbox appendMany", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["events"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineOutboxAppendManyScenarios({
    label: "postgres",
    openSink: () => {
      let count = 0
      const db = drizzle(pool, { logger: { logQuery: () => { count += 1 } } })
      const persistence = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never })
      return { sink: createDrizzleOutboxSinkFactory(outbox, mapNestedOutboxRecord).create(persistence), statements: () => count }
    },
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox_events`) },
    snapshot: async () => (await pool.query(`SELECT id, idempotency_scope, idempotency_key, event_fingerprint, event_type, aggregate_id, payload::text AS payload FROM ${SCHEMA}.outbox_events ORDER BY id`)).rows.map((row) => JSON.stringify(row)),
  })
})
