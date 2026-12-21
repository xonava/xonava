import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createD1FullTextSearchPort, d1FullTextIndexSql } from "@xonava/adapters/drizzle-d1"
import { defineFullTextSearchSuite, FULL_TEXT_ROWS } from "../shared/fullTextSearch.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const docs = sqliteTable("ft_docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title").notNull(), body: text("body").notNull() })
const entity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
let fixture: D1Fixture
let db: ReturnType<typeof drizzle>

beforeAll(async () => {
  fixture = await openD1Fixture()
  db = drizzle(fixture.db as never)
  await fixture.db.exec("CREATE TABLE ft_docs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL)")
  for (const row of FULL_TEXT_ROWS) await fixture.db.prepare("INSERT INTO ft_docs VALUES (?,?,?,?)").bind(...row).run()
  for (const statement of d1FullTextIndexSql(entity, { fields: ["title", "body"] })) await fixture.db.prepare(statement).run()
})
afterAll(async () => { await fixture?.close() })

defineFullTextSearchSuite("D1", { port: (tenantField) => createD1FullTextSearchPort(db as never, entity, { portKey: "docs", fields: ["title", "body"], ...(tenantField ? { tenantField } : {}) }) })

describe("D1 without the FTS5 table", () => {
  it("refuses with a Fix instead of scanning", async () => {
    await fixture.db.exec("CREATE TABLE ft_bare (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL)")
    const bare = sqliteTable("ft_bare", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title").notNull(), body: text("body").notNull() })
    const port = createD1FullTextSearchPort(db as never, { definition: { name: "bare" }, table: bare, columnMap: { id: bare.id, tenantId: bare.tenantId, title: bare.title, body: bare.body } }, { portKey: "bare", fields: ["title", "body"] })
    await expect(port.search({ scope: { kind: "tenant", tenantId: "t1" }, text: "alpha", fields: ["title", "body"], limit: 5, consistency: "strong" })).rejects.toThrow(/has no FTS5 table "ft_bare_fts"\. Fix: create it with fullTextSearchIndexSql/)
  })
})
