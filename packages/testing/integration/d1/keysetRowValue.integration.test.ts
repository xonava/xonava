import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { defineKeysetRowValueSuite, KEYSET_ROWS, type KeysetRowValueHarness } from "../shared/keysetRowValue.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("keyset_items", { id: text("id").primaryKey(), grp: integer("grp").notNull(), name: text("name").notNull() })
let fixture: D1Fixture

beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE keyset_items (id TEXT PRIMARY KEY, grp INTEGER NOT NULL, name TEXT NOT NULL)")
  await fixture.db.exec("CREATE INDEX keyset_items_idx ON keyset_items(grp, name, id)")
  await fixture.db.prepare(`WITH RECURSIVE s(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM s WHERE i < ${KEYSET_ROWS - 1})
INSERT INTO keyset_items SELECT 'r' || substr('000000' || i, -6), i % 40, 'n' || substr('0000' || (i % 250), -4) FROM s`).run()
}, 60_000)
afterAll(async () => { await fixture.close() })

const harness: KeysetRowValueHarness = {
  dialect: "sqlite",
  get db() { return drizzle(fixture.db as never) as never },
  table: items as never,
  rowValue: true,
  run: async (query) => ((await fixture.db.prepare(query.sql).bind(...query.params).all()).results as Array<{ id: string }>).map((row) => row.id),
  explain: async (query) => {
    const rows = (await fixture.db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.params).all()).results as Array<{ detail: string }>
    const plan = rows.map((row) => row.detail).join("\n")
    return { plan, usesIndex: /SEARCH keyset_items USING (COVERING )?INDEX keyset_items_idx \(\(grp,name,id\)[<>]\(\?,\?,\?\)\)/.test(plan) }
  },
}
defineKeysetRowValueSuite("D1", () => harness)
