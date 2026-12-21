import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { defineKeysetRowValueSuite, KEYSET_ROWS, type KeysetRowValueHarness } from "../shared/keysetRowValue.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "keyset_rv_it"
const items = pgSchema(SCHEMA).table("items", { id: text("id").primaryKey(), grp: integer("grp").notNull(), name: text("name").notNull() })
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const db = drizzle(pool)

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.items(id text primary key, grp int not null, name text not null);
INSERT INTO ${SCHEMA}.items SELECT 'r'||lpad(i::text,6,'0'), i%40, 'n'||lpad((i%250)::text,4,'0') FROM generate_series(0,${KEYSET_ROWS - 1}) i;
CREATE INDEX items_keyset ON ${SCHEMA}.items(grp, (name COLLATE "C"), id COLLATE "C");
ANALYZE ${SCHEMA}.items`)
}, 60_000)
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

const harness: KeysetRowValueHarness = {
  dialect: "postgres",
  db: db as never,
  table: items as never,
  rowValue: true,
  run: async (query) => (await pool.query({ text: query.sql, values: query.params as never[], rowMode: "array" })).rows.map((row) => String(row[0])),
  explain: async (query) => {
    const plan = (await pool.query(`EXPLAIN (ANALYZE, BUFFERS OFF) ${query.sql}`, query.params as never[])).rows.map((row) => String(row["QUERY PLAN"])).join("\n")
    return { plan, usesIndex: /Index (Only )?Scan.*items_keyset/.test(plan) && !/Rows Removed by Filter: \d{3,}/.test(plan) }
  },
}
defineKeysetRowValueSuite("PostgreSQL", () => harness)
