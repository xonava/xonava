import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, defineDrizzleEntity, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { CODEC_ENTITY, codecFields, durableCodecs, durableCodecSuite, durableOptions, PARENT_ENTITY, parentOptions, PLAIN_ENTITY } from "../shared/durableCodecs.js"
import { pgCertificationUrl } from "./database.js"

// Own schema: other suites use the same server concurrently.
const SCHEMA = "durable_codecs_it"
const columns = {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), label: text("label").notNull(),
  parentId: text("parent_id"), price: text("price"), paidAt: text("paid_at").notNull(), memo: text("memo"), version: integer("version").notNull(),
}
const schema = pgSchema(SCHEMA)
const codecTable = schema.table("codec_items", columns)
const plainTable = schema.table("plain_items", columns)
const parentTable = schema.table("parents", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })

const registry = new DrizzleEntityRegistry()
const { definition: codec } = defineDrizzleEntity(codecTable, { ...durableOptions, registry, durableCodecs, entity: { name: CODEC_ENTITY, fields: codecFields } } as never)
const { definition: plain } = defineDrizzleEntity(plainTable, { ...durableOptions, moduleKey: "durable.plain", registry, entity: { name: PLAIN_ENTITY } } as never)

const { definition: parent } = defineDrizzleEntity(parentTable, { ...parentOptions(() => codec), registry, entity: { name: PARENT_ENTITY } } as never)

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry })
const DDL = "id text primary key, tenant_id text not null, label text not null, parent_id text, price text, paid_at text not null, memo text, version integer not null"

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.codec_items(${DDL}); CREATE TABLE ${SCHEMA}.plain_items(${DDL}); CREATE TABLE ${SCHEMA}.parents(id text primary key, tenant_id text not null, name text not null)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

const table = (name: "codec" | "plain") => `${SCHEMA}.${name}_items`
durableCodecSuite("PostgreSQL", {
  parent: parent as never, writeParent: async (id, tenantId) => { await pool.query(`INSERT INTO ${SCHEMA}.parents(id, tenant_id, name) VALUES ($1, $2, 'p')`, [id, tenantId]) }, setParent: async (id, parentId) => { await pool.query(`UPDATE ${table("codec")} SET parent_id = $2 WHERE id = $1`, [id, parentId]) },
  codec: codec as never, plain: plain as never, provider: () => provider,
  stored: async (name, id) => (await pool.query(`SELECT price, paid_at, memo FROM ${table(name)} WHERE id = $1`, [id])).rows[0] ?? null,
  count: async (name) => Number((await pool.query(`SELECT count(*) AS c FROM ${table(name)}`)).rows[0].c),
  writeRawCodecRow: async (id, tenantId, price) => { await pool.query(`INSERT INTO ${table("codec")}(id, tenant_id, label, price, paid_at, version) VALUES ($1, $2, 'raw', $3, '2024-01-01T00:00:00.000Z', 1)`, [id, tenantId, price]) },
})
