import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlPersistenceProvider, defineDrizzleEntity, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { CODEC_ENTITY, codecFields, durableCodecs, durableCodecSuite, durableOptions, PARENT_ENTITY, parentOptions, PLAIN_ENTITY } from "../shared/durableCodecs.js"
import { mysqlCertificationUrl } from "./database.js"

// Private table names: other suites use the same database.
const CODEC_TABLE = "dc_codec_items"
const PLAIN_TABLE = "dc_plain_items"
const columns = {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), label: varchar("label", { length: 255 }).notNull(),
  parentId: varchar("parent_id", { length: 100 }), price: varchar("price", { length: 64 }), paidAt: varchar("paid_at", { length: 64 }).notNull(), memo: varchar("memo", { length: 255 }), version: int("version").notNull(),
}
const codecTable = mysqlTable(CODEC_TABLE, columns)
const plainTable = mysqlTable(PLAIN_TABLE, columns)
const PARENT_TABLE = "dc_parents"
const parentTable = mysqlTable(PARENT_TABLE, { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull() })

const registry = new DrizzleMySqlEntityRegistry()
const { definition: codec } = defineDrizzleEntity(codecTable, { ...durableOptions, registry, durableCodecs, entity: { name: CODEC_ENTITY, fields: codecFields } } as never)
const { definition: plain } = defineDrizzleEntity(plainTable, { ...durableOptions, moduleKey: "durable.plain", registry, entity: { name: PLAIN_ENTITY } } as never)

const { definition: parent } = defineDrizzleEntity(parentTable, { ...parentOptions(() => codec), registry, entity: { name: PARENT_ENTITY } } as never)

const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })
const DDL = "(id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, label VARCHAR(255) NOT NULL, parent_id VARCHAR(100), price VARCHAR(64), paid_at VARCHAR(64) NOT NULL, memo VARCHAR(255), version INT NOT NULL) ENGINE=InnoDB"

beforeAll(async () => {
  for (const name of [CODEC_TABLE, PLAIN_TABLE]) { await pool.query(`DROP TABLE IF EXISTS ${name}`); await pool.query(`CREATE TABLE ${name} ${DDL}`) }
  await pool.query(`DROP TABLE IF EXISTS ${PARENT_TABLE}`)
  await pool.query(`CREATE TABLE ${PARENT_TABLE} (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL) ENGINE=InnoDB`)
})
afterAll(async () => {
  for (const name of [CODEC_TABLE, PLAIN_TABLE, PARENT_TABLE]) await pool.query(`DROP TABLE IF EXISTS ${name}`)
  await pool.end()
})

const table = (name: "codec" | "plain") => (name === "codec" ? CODEC_TABLE : PLAIN_TABLE)
durableCodecSuite("MySQL", {
  parent: parent as never, writeParent: async (id, tenantId) => { await pool.query(`INSERT INTO ${PARENT_TABLE}(id, tenant_id, name) VALUES (?, ?, 'p')`, [id, tenantId]) }, setParent: async (id, parentId) => { await pool.query(`UPDATE ${CODEC_TABLE} SET parent_id = ? WHERE id = ?`, [parentId, id]) },
  codec: codec as never, plain: plain as never, provider: () => provider,
  stored: async (name, id) => { const [rows] = await pool.query(`SELECT price, paid_at, memo FROM ${table(name)} WHERE id = ?`, [id]); return (rows as never[])[0] ?? null },
  count: async (name) => { const [rows] = await pool.query(`SELECT count(*) AS c FROM ${table(name)}`); return Number((rows as Array<{ c: unknown }>)[0]!.c) },
  writeRawCodecRow: async (id, tenantId, price) => { await pool.query(`INSERT INTO ${CODEC_TABLE}(id, tenant_id, label, price, paid_at, version) VALUES (?, ?, 'raw', ?, '2024-01-01T00:00:00.000Z', 1)`, [id, tenantId, price]) },
})
