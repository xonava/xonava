import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { PgAtomicRecordBackend, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, createDrizzlePgGovernanceScrubber, pgGovernanceScrubTables, createDrizzlePgOutboxSealing, createDrizzlePgOutboxStore, outboxRowSeal } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { createOutboxSealer, type DurableOutboxRecord, type OutboxDeliveryKey, type OutboxDeliveryRecord, type OutboxRecord } from "@xonava/core/events"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineOutboxSealScenarios, outboxKeyring, sealRecord } from "../shared/outboxSeal.js"

const SCHEMA = "df_outbox_seal"
const { outboxEvents: outbox, auditChainMarkers: markers } = createPgFrameworkSchema({ schema: SCHEMA })
const mapRecord = (record: OutboxRecord) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })

describe("PostgreSQL sealed outbox", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 24 })
  const db = drizzle(pool)
  const provider = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never }) as unknown as InteractiveTransactionProvider
  const append = async (records: readonly ReturnType<typeof sealRecord>[], sealed = true, fail = false) => {
    const factory = createDrizzleOutboxSinkFactory(outbox, mapRecord, sealed ? createOutboxSealer(outboxKeyring) : undefined)
    await provider.runInTransaction(async (scoped) => {
      const sink = factory.create(scoped)
      if (records.length > 1) await sink.appendMany!(records)
      else await sink.append(records[0]!)
      if (fail) throw new Error("business failure")
    })
  }
  const store = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: "seal_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  const text = (statement: string) => { let n = 0; return statement.replaceAll("{outbox}", `${SCHEMA}.outbox_events`).replace(/\?/g, () => `$${++n}`) }
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["audit", "events"])
    await pool.query("DROP TABLE IF EXISTS seal_delivery_records")
    await pool.query("CREATE TABLE seal_delivery_records (record_key text PRIMARY KEY, record jsonb NOT NULL, revision bigint NOT NULL DEFAULT 0)")
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.query("DROP TABLE IF EXISTS seal_delivery_records"); await pool.end() })

  defineOutboxSealScenarios({
    label: "postgres",
    append: (records, sealed) => append(records, sealed),
    appendThenFail: (records) => append(records, true, true),
    store,
    sealing: (required) => createDrizzlePgOutboxSealing({ db, table: outbox, markers, keyring: outboxKeyring, ...(required === undefined ? {} : { required }) }),
    read: async (id) => {
      const [row] = (await db.select().from(outbox)).filter((candidate) => candidate.id === id)
      return { ...sealRecord(id), id: row!.id, type: row!.eventType, version: row!.eventVersion, payload: row!.payload, provenance: row!.provenance as never, occurredAt: row!.occurredAt, seal: undefined, ...outboxRowSeal(row!) } as DurableOutboxRecord
    },
    scrubber: () => createDrizzlePgGovernanceScrubber(db, pgGovernanceScrubTables(createPgFrameworkSchema({ schema: SCHEMA })), { auditKeyring: outboxKeyring }),
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params)).rows,
    editDelivery: async (messageId, edit) => {
      const { rows } = await pool.query("SELECT record_key, record FROM seal_delivery_records")
      const row = rows.find((candidate) => candidate.record.envelope.messageId === messageId)
      await pool.query("UPDATE seal_delivery_records SET record = $1 WHERE record_key = $2", [JSON.stringify(edit(row.record)), row.record_key])
    },
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox_events, ${SCHEMA}.audit_chain_markers, seal_delivery_records`) },
  })
})
