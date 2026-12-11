import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, defineDrizzleEntity, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { CODEC_ENTITY, codecFields, durableCodecs, durableCodecSuite, durableOptions, PLAIN_ENTITY } from "../shared/durableCodecs.js"
import { pgCertificationUrl } from "./database.js"

// Own schema: other suites use the same server concurrently.
const SCHEMA = "durable_codecs_it"
const columns = {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), label: text("label").notNull(),
  price: text("price"), paidAt: text("paid_at").notNull(), memo: text("memo"), version: integer("version").notNull(),
}
const schema = pgSchema(SCHEMA)
const codecTable = schema.table("codec_items", columns)
const plainTable = schema.table("plain_items", columns)

const registry = new DrizzleEntityRegistry()
const { definition: codec } = defineDrizzleEntity(codecTable, { ...durableOptions, registry, durableCodecs, entity: { name: CODEC_ENTITY, fields: codecFields } } as never)
const { definition: plain } = defineDrizzleEntity(plainTable, { ...durableOptions, moduleKey: "durable.plain", registry, entity: { name: PLAIN_ENTITY } } as never)

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry })
const DDL = "id text primary key, tenant_id text not null, label text not null, price text, paid_at text not null, memo text, version integer not null"

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.codec_items(${DDL}); CREATE TABLE ${SCHEMA}.plain_items(${DDL})`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

const table = (name: "codec" | "plain") => `${SCHEMA}.${name}_items`
durableCodecSuite("PostgreSQL", {
  codec: codec as never, plain: plain as never, provider: () => provider,
  stored: async (name, id) => (await pool.query(`SELECT price, paid_at, memo FROM ${table(name)} WHERE id = $1`, [id])).rows[0] ?? null,
  count: async (name) => Number((await pool.query(`SELECT count(*) AS c FROM ${table(name)}`)).rows[0].c),
  writeRawCodecRow: async (id, tenantId, price) => { await pool.query(`INSERT INTO ${table("codec")}(id, tenant_id, label, price, paid_at, version) VALUES ($1, $2, 'raw', $3, '2024-01-01T00:00:00.000Z', 1)`, [id, tenantId, price]) },
})
