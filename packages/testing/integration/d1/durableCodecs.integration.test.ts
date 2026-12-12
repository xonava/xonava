import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, defineDrizzleEntity, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { CODEC_ENTITY, codecFields, durableCodecs, durableCodecSuite, durableOptions, PARENT_ENTITY, parentOptions, PLAIN_ENTITY } from "../shared/durableCodecs.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const columns = {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), label: text("label").notNull(),
  parentId: text("parent_id"), price: text("price"), paidAt: text("paid_at").notNull(), memo: text("memo"), version: integer("version").notNull(),
}
const codecTable = sqliteTable("dc_codec_items", columns)
const plainTable = sqliteTable("dc_plain_items", columns)
const parentTable = sqliteTable("dc_parents", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })
// D1 applies a conditional update as an atomic batch and fences it with this assertion table.
const assertions = sqliteTable("dc_assertions", { expectedAffectedRows: integer("expected_affected_rows"), actualAffectedRows: integer("actual_affected_rows") })

const registry = new DrizzleEntityRegistry()
const { definition: codec } = defineDrizzleEntity(codecTable, { ...durableOptions, registry, durableCodecs, entity: { name: CODEC_ENTITY, fields: codecFields } } as never)
const { definition: plain } = defineDrizzleEntity(plainTable, { ...durableOptions, moduleKey: "durable.plain", registry, entity: { name: PLAIN_ENTITY } } as never)

const { definition: parent } = defineDrizzleEntity(parentTable, { ...parentOptions(() => codec), registry, entity: { name: PARENT_ENTITY } } as never)

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
const DDL = "(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, label TEXT NOT NULL, parent_id TEXT, price TEXT, paid_at TEXT NOT NULL, memo TEXT, version INTEGER NOT NULL)"

beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec(`CREATE TABLE dc_codec_items ${DDL}`)
  await fixture.db.exec(`CREATE TABLE dc_plain_items ${DDL}`)
  await fixture.db.exec("CREATE TABLE dc_parents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE dc_assertions (expected_affected_rows INTEGER, actual_affected_rows INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows))")
  provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, mutationAssertionTable: assertions } as never)
})
afterAll(async () => { await fixture.close() })

const table = (name: "codec" | "plain") => `dc_${name}_items`
durableCodecSuite("D1", {
  parent: parent as never, writeParent: async (id, tenantId) => { await fixture.db.prepare("INSERT INTO dc_parents(id, tenant_id, name) VALUES (?, ?, 'p')").bind(id, tenantId).run() }, setParent: async (id, parentId) => { await fixture.db.prepare("UPDATE dc_codec_items SET parent_id = ? WHERE id = ?").bind(parentId, id).run() },
  codec: codec as never, plain: plain as never, provider: () => provider,
  stored: async (name, id) => (await fixture.db.prepare(`SELECT price, paid_at, memo FROM ${table(name)} WHERE id = ?`).bind(id).first()) ?? null,
  count: async (name) => Number(await fixture.db.prepare(`SELECT count(*) AS c FROM ${table(name)}`).first("c")),
  writeRawCodecRow: async (id, tenantId, price) => { await fixture.db.prepare("INSERT INTO dc_codec_items(id, tenant_id, label, price, paid_at, version) VALUES (?, ?, 'raw', ?, '2024-01-01T00:00:00.000Z', 1)").bind(id, tenantId, price).run() },
})
