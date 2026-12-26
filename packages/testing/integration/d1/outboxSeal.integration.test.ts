import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { D1AtomicRecordBackend, DrizzleEntityRegistry, createDrizzleD1GovernanceScrubber, d1GovernanceScrubTables, createDrizzleD1OutboxSealing, createDrizzleD1OutboxStore, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, outboxRowSeal } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { createOutboxSealer, type DurableOutboxRecord, type OutboxDeliveryKey, type OutboxDeliveryRecord, type OutboxRecord } from "@xonava/core/events"
import { outboxCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineOutboxSealScenarios, outboxKeyring, sealRecord } from "../shared/outboxSeal.js"

const { outboxEvents: outbox, auditChainMarkers: markers } = createD1FrameworkSchema()
const mapRecord = (record: OutboxRecord) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })

describe("D1 sealed outbox", () => {
  let fixture: D1Fixture
  let db: ReturnType<typeof drizzle>
  beforeAll(async () => {
    fixture = await openShippedD1Database(["audit", "events"])
    db = drizzle(fixture.db as never)
    await fixture.db.prepare("CREATE TABLE seal_delivery_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)").run()
  })
  afterAll(async () => { await fixture?.close() })
  const provider = (sealed: boolean) => createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), outboxTable: outbox, mapOutboxRecord: mapRecord, ...(sealed ? { outboxSealer: createOutboxSealer(outboxKeyring) } : {}) } as never) as unknown as SemanticAtomicBatchProvider
  const backend = () => new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "seal_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })
  let store: ReturnType<typeof createDrizzleD1OutboxStore>
  const lazyStore = new Proxy({} as ReturnType<typeof createDrizzleD1OutboxStore>, { get: (_target, name) => { store ??= createDrizzleD1OutboxStore(backend()); const value = Reflect.get(store, name) as unknown; return typeof value === "function" ? value.bind(store) : value } })
  const text = (statement: string) => statement.replaceAll("{outbox}", "outbox_events")

  defineOutboxSealScenarios({
    label: "d1",
    // The batch path for sealed records, the sink for unsealed ones: both writers of the table.
    append: async (records, sealed = true) => {
      if (sealed) { await provider(true).executeSemanticAtomicBatch(records.map(outboxCommand)); return }
      const sink = createDrizzleOutboxSinkFactory(outbox, mapRecord).create(provider(false) as never)
      await sink.appendMany!(records)
    },
    // The same id under a second key breaks the primary key, and D1 rolls the whole batch back.
    appendThenFail: async (records) => { await provider(true).executeSemanticAtomicBatch([...records, ...records.map((record) => ({ ...record, idempotencyKey: `${record.idempotencyKey}-again` }))].map(outboxCommand)) },
    store: lazyStore,
    sealing: (required) => createDrizzleD1OutboxSealing({ db, table: outbox, markers, keyring: outboxKeyring, ...(required === undefined ? {} : { required }) }),
    read: async (id) => {
      const row = (await db.select().from(outbox)).find((candidate) => candidate.id === id)!
      return { ...sealRecord(id), id: row.id, type: row.eventType, version: row.eventVersion, payload: row.payload, provenance: row.provenance as never, occurredAt: row.occurredAt as unknown as Date, ...outboxRowSeal(row) } as DurableOutboxRecord
    },
    scrubber: () => createDrizzleD1GovernanceScrubber(db, d1GovernanceScrubTables(createD1FrameworkSchema()), { auditKeyring: outboxKeyring }),
    exec: async (statement, params = []) => { await fixture.db.prepare(text(statement)).bind(...params).run() },
    query: async (statement, params = []) => ((await fixture.db.prepare(text(statement)).bind(...params).all()).results ?? []) as Record<string, unknown>[],
    editDelivery: async (messageId, edit) => {
      const rows = ((await fixture.db.prepare("SELECT record_key, record FROM seal_delivery_records").all()).results ?? []) as { record_key: string; record: string }[]
      const row = rows.map((entry) => ({ key: entry.record_key, record: JSON.parse(entry.record) as { envelope: { messageId: string } } & Record<string, unknown> })).find((entry) => entry.record.envelope.messageId === messageId)!
      await fixture.db.prepare("UPDATE seal_delivery_records SET record = ? WHERE record_key = ?").bind(JSON.stringify(edit(row.record)), row.key).run()
    },
    reset: async () => { for (const table of ["outbox_events", "audit_chain_markers", "seal_delivery_records"]) await fixture.db.prepare(`DELETE FROM ${table}`).run() },
  })
})
