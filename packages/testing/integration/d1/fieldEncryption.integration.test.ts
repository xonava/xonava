import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleAuditSinkFactory, createDrizzleD1IdempotencyStore, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, DrizzleD1TemporalHistoryStore, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { fieldEncryptionSuite, mapEncryptedOutboxRecord, personDescriptor } from "../shared/fieldEncryption.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const { idempotencyReceipts, idempotencyAssertions, auditRecords, outboxEvents } = createD1FrameworkSchema()
const people = sqliteTable("fe_people", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret"), secretIndex: text("secret_index"), tags: text("tags"), version: integer("version").notNull() })
const TEMPORAL = ["framework_temporal_heads", "framework_temporal_revisions", "framework_temporal_snapshots"]

let fixture: D1Fixture
let tables: string[]
beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE fe_people (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, secret TEXT, secret_index TEXT, tags TEXT, version INTEGER NOT NULL)")
  const found = await fixture.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()
  tables = found.results.map((row) => row.name)
})
afterAll(async () => { await fixture?.close() })

const written = () => tables.filter((name) => name === "fe_people" || TEMPORAL.includes(name) || ["idempotency_receipts", "audit_records", "outbox_events"].some((suffix) => name.endsWith(suffix)))

fieldEncryptionSuite("D1", {
  provider: (fieldEncryption, descriptor = personDescriptor) => createDrizzlePersistenceProvider({
    db: drizzle(fixture.db as never), auditTable: auditRecords, outboxTable: outboxEvents, mapOutboxRecord: mapEncryptedOutboxRecord, ...(fieldEncryption ? { fieldEncryption } : {}),
    idempotencyTable: idempotencyReceipts, idempotencyAssertionTable: idempotencyAssertions, mutationAssertionTable: idempotencyAssertions,
    registry: new DrizzleEntityRegistry().register(descriptor, people, { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret, secretIndex: people.secretIndex, tags: people.tags, version: people.version }),
  } as never),
  raw: async (id) => (await fixture.db.prepare("SELECT secret, secret_index, tags, version FROM fe_people WHERE id = ?").bind(id).first()) as never,
  setRaw: async (id, column, value) => { await fixture.db.prepare(`UPDATE fe_people SET ${column} = ? WHERE id = ?`).bind(value, id).run() },
  insertPlaintext: async (id, tenantId, secret) => { await fixture.db.prepare("INSERT INTO fe_people(id, tenant_id, name, secret, version) VALUES (?, ?, 'n', ?, 1)").bind(id, tenantId, secret).run() },
  dump: async () => JSON.stringify(await Promise.all(written().map(async (table) => (await fixture.db.prepare(`SELECT * FROM ${table}`).all()).results))),
  reset: async () => { for (const table of written()) await fixture.db.prepare(`DELETE FROM ${table}`).run() },
  auditSinkFactory: createDrizzleAuditSinkFactory(auditRecords),
  outboxSinkFactory: createDrizzleOutboxSinkFactory(outboxEvents, mapEncryptedOutboxRecord),
  idempotencyPort: () => createDrizzleD1IdempotencyStore(drizzle(fixture.db as never) as never, idempotencyReceipts),
  temporalStore: () => new DrizzleD1TemporalHistoryStore(fixture.db as never),
})
