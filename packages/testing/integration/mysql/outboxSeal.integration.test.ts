import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlGovernanceScrubber, mysqlGovernanceScrubTables, createDrizzleMySqlOutboxSealing, createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore, outboxRowSeal } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { createOutboxSealer, type DurableOutboxRecord, type OutboxRecord } from "@xonava/core/events"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { mysqlCertificationUrl, openMySqlFixture } from "./database.js"
import { defineOutboxSealScenarios, outboxKeyring, sealRecord } from "../shared/outboxSeal.js"

const { outbox, auditChainMarkers: markers } = createMySqlFrameworkSchema()
const mapRecord = (record: OutboxRecord) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })

describe("MySQL sealed outbox", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 24, timezone: "Z" })
  const db = drizzle(pool)
  const provider = createDrizzleMySqlPersistenceProvider({ db, registry: new DrizzleMySqlEntityRegistry() } as never) as unknown as InteractiveTransactionProvider
  const append = async (records: readonly ReturnType<typeof sealRecord>[], sealed = true, fail = false) => {
    const factory = createDrizzleMySqlOutboxSinkFactory(outbox, mapRecord, sealed ? createOutboxSealer(outboxKeyring) : undefined)
    await provider.runInTransaction(async (scoped) => {
      const sink = factory.create(scoped)
      if (records.length > 1) await sink.appendMany!(records)
      else await sink.append(records[0]!)
      if (fail) throw new Error("business failure")
    })
  }
  let fixturePool: Awaited<ReturnType<typeof openMySqlFixture>>["pool"]
  const reset = async () => { for (const table of ["outbox", "audit_chain_markers", "atomic_records"]) await pool.query(`DELETE FROM ${table}`) }
  beforeAll(async () => { fixturePool = (await openMySqlFixture()).pool })
  afterAll(async () => { await reset(); await pool.end(); await fixturePool.end() })
  const text = (statement: string) => statement.replaceAll("{outbox}", "outbox")
  const store = createMySqlOutboxStore(pool)

  defineOutboxSealScenarios({
    label: "mysql",
    append: (records, sealed) => append(records, sealed),
    appendThenFail: (records) => append(records, true, true),
    store: store as never,
    sealing: (required) => createDrizzleMySqlOutboxSealing({ db, table: outbox, markers, keyring: outboxKeyring, ...(required === undefined ? {} : { required }) }),
    read: async (id) => {
      const row = (await db.select().from(outbox)).find((candidate) => candidate.id === id)!
      const provenance = (row.sealedProvenance ?? sealRecord(id).provenance) as never
      return { ...sealRecord(id), id: row.id, type: row.eventType, version: row.eventVersion, payload: row.payload, provenance, occurredAt: row.occurredAt, ...outboxRowSeal(row) } as DurableOutboxRecord
    },
    scrubber: () => createDrizzleMySqlGovernanceScrubber(db, mysqlGovernanceScrubTables(createMySqlFrameworkSchema()), { auditKeyring: outboxKeyring }),
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params))[0] as Record<string, unknown>[],
    editDelivery: async (messageId, edit) => {
      const [rows] = await pool.query("SELECT record_key, record FROM atomic_records")
      const row = (rows as { record_key: string; record: unknown }[]).map((entry) => ({ key: entry.record_key, record: (typeof entry.record === "string" ? JSON.parse(entry.record) : entry.record) as { envelope: { messageId: string } } & Record<string, unknown> })).find((entry) => entry.record.envelope.messageId === messageId)!
      await pool.query("UPDATE atomic_records SET record = ? WHERE record_key = ?", [JSON.stringify(edit(row.record)), row.key])
    },
    reset,
  })
})
