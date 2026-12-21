import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { LIST_TOTALS_ENTITY } from "../shared/listTotals.js"
import { defineUpdatePinnedSuite } from "../shared/updatePinnedStatements.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "update_pinned_it"
const items = pgSchema(SCHEMA).table("items", { id: text("id").primaryKey(), grp: text("grp").notNull(), rank: integer("rank").notNull() })
const registry = { get: (name: string) => name === LIST_TOTALS_ENTITY ? { table: items, columnMap: { id: items.id, grp: items.grp, rank: items.rank } } : undefined }

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const statements: string[] = []
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool, { logger: { logQuery: (sql) => { statements.push(sql) } } }), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.items(id text primary key, grp text not null, rank int not null)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineUpdatePinnedSuite("PostgreSQL", { provider: () => provider, statements: () => statements, reset: () => { statements.length = 0 } })
