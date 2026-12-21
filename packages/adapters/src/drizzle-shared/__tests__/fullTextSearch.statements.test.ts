import { describe, expect, it } from "vitest"
import { PgDialect, pgSchema, pgTable, text } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import { createFullTextSearchPort, driverRows, fullTextSearchIndexSql, prefixSearchIndexSql } from "../fullTextSearch"
import { createPgFullTextSearchPort, pgFullTextIndexSql, pgPrefixSearchIndexSql } from "../../drizzle-pg/fullTextSearch"
import { createMySqlFullTextSearchPort, mySqlFullTextIndexSql, mySqlPrefixSearchIndexSql } from "../../drizzle-mysql/fullTextSearch"
import { createD1FullTextSearchPort, d1FullTextIndexSql, d1PrefixSearchIndexSql } from "../../drizzle-d1/fullTextSearch"

const docs = pgTable("docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title"), body: text("body") })
const entity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const scoped = pgSchema("app").table("docs", { id: text("id").primaryKey(), title: text("title") })
const scopedEntity = { definition: { name: "doc" }, table: scoped, columnMap: { id: scoped.id, title: scoped.title } }
const dialect = new PgDialect()
const request = { scope: { kind: "tenant" as const, tenantId: "t1" }, text: "alpha", fields: ["title", "body"], limit: 7, consistency: "strong" as const }

async function statementOf(kind: "postgres" | "mysql" | "sqlite", options: Record<string, unknown> = {}) {
  const seen: string[] = []
  const port = createFullTextSearchPort(kind, entity, async (query: SQL) => { const built = dialect.sqlToQuery(query); seen.push(built.sql.replace(/\$\d+/g, "?")); return /sqlite_master/.test(built.sql) ? [{ name: "docs_fts" }] : [] }, { portKey: "docs", fields: ["title", "body"], ...options })
  await port.search(request)
  return seen.at(-1)!
}

describe("exact statements", () => {
  it("PostgreSQL ranks by ts_rank and orders ties by key", async () => {
    const doc = `to_tsvector('simple', coalesce("title"::text, '') || ' ' || coalesce("body"::text, ''))`
    expect(await statementOf("postgres", { tenantField: "tenantId" })).toBe(`SELECT CAST("id" AS TEXT) AS id, ts_rank(${doc}, plainto_tsquery('simple', ?))::float8 AS score FROM "docs" WHERE ${doc} @@ plainto_tsquery('simple', ?) AND "tenant_id" = ? ORDER BY score DESC, id ASC LIMIT ?`)
    expect(await statementOf("postgres", { pgConfig: "english" })).toContain("plainto_tsquery('english', ?)")
  })
  it("MySQL matches the index columns in natural-language mode", async () => {
    expect(await statementOf("mysql", { tenantField: "tenantId" })).toBe("SELECT CAST(`id` AS CHAR) AS id, MATCH(`title`, `body`) AGAINST (? IN NATURAL LANGUAGE MODE) AS score FROM `docs` WHERE MATCH(`title`, `body`) AGAINST (? IN NATURAL LANGUAGE MODE) AND `tenant_id` = ? ORDER BY score DESC, id ASC LIMIT ?")
  })
  it("SQLite joins the FTS5 table to the row by rowid and ranks by bm25", async () => {
    expect(await statementOf("sqlite", { tenantField: "tenantId" })).toBe(`SELECT CAST(t."id" AS TEXT) AS id, -bm25("docs_fts") AS score FROM "docs_fts" JOIN "docs" AS t ON t.rowid = "docs_fts".rowid WHERE "docs_fts" MATCH ? AND t."tenant_id" = ? ORDER BY bm25("docs_fts") ASC, id ASC LIMIT ?`)
    expect(await statementOf("sqlite")).not.toContain("tenant_id")
  })
  it("qualifies the table with its schema and keeps the key field it was given", () => {
    expect(fullTextSearchIndexSql("postgres", scopedEntity, { fields: ["title"] })[0]).toContain('ON "app"."docs" USING GIN')
    expect(fullTextSearchIndexSql("mysql", scopedEntity, { fields: ["title"], schema: "shop" })[0]).toBe("CREATE FULLTEXT INDEX `docs_title_ft_idx` ON `shop`.`docs` (`title`);")
    expect(prefixSearchIndexSql("mysql", entity, { fields: ["title", "body"] })).toEqual(["CREATE INDEX `docs_title_prefix_idx` ON `docs` (`title`(191));", "CREATE INDEX `docs_body_prefix_idx` ON `docs` (`body`(191));"])
  })
  it("emits the whole FTS5 set, triggers included, with every column in each", () => {
    const [table, insert, remove, update, rebuild] = fullTextSearchIndexSql("sqlite", entity, { fields: ["title", "body"] })
    expect(table).toBe(`CREATE VIRTUAL TABLE IF NOT EXISTS "docs_fts" USING fts5("title", "body", content="docs", content_rowid='rowid');`)
    expect(insert).toBe(`CREATE TRIGGER IF NOT EXISTS "docs_fts_ai" AFTER INSERT ON "docs" BEGIN INSERT INTO "docs_fts"(rowid, "title", "body") VALUES (new.rowid, new."title", new."body"); END;`)
    expect(remove).toBe(`CREATE TRIGGER IF NOT EXISTS "docs_fts_ad" AFTER DELETE ON "docs" BEGIN INSERT INTO "docs_fts"("docs_fts", rowid, "title", "body") VALUES ('delete', old.rowid, old."title", old."body"); END;`)
    expect(update).toBe(`CREATE TRIGGER IF NOT EXISTS "docs_fts_au" AFTER UPDATE ON "docs" BEGIN INSERT INTO "docs_fts"("docs_fts", rowid, "title", "body") VALUES ('delete', old.rowid, old."title", old."body"); INSERT INTO "docs_fts"(rowid, "title", "body") VALUES (new.rowid, new."title", new."body"); END;`)
    expect(rebuild).toBe(`INSERT INTO "docs_fts"("docs_fts") VALUES ('rebuild');`)
  })
  it("refuses an index name past the identifier limit", () => {
    const long = pgTable("a".repeat(60), { id: text("id").primaryKey(), title: text("title") })
    expect(() => fullTextSearchIndexSql("postgres", { definition: { name: "x" }, table: long, columnMap: { id: long.id, title: long.title } }, { fields: ["title"] })).toThrow("longer than 63 characters")
    const edge = pgTable("a".repeat(49), { id: text("id").primaryKey(), title: text("title") })
    expect(() => fullTextSearchIndexSql("sqlite", { definition: { name: "x" }, table: edge, columnMap: { id: edge.id, title: edge.title } }, { fields: ["title"] })).not.toThrow()
  })
  it("quotes identifiers that contain quote characters", () => {
    const odd = pgTable("we\"ird", { id: text("id").primaryKey(), title: text("ti`tle") })
    const oddEntity = { definition: { name: "x" }, table: odd, columnMap: { id: odd.id, title: odd.title } }
    expect(fullTextSearchIndexSql("mysql", oddEntity, { fields: ["title"] })[0]).toContain("`we\"ird`")
    expect(fullTextSearchIndexSql("mysql", oddEntity, { fields: ["title"] })[0]).toContain("`ti``tle`")
    expect(fullTextSearchIndexSql("postgres", oddEntity, { fields: ["title"] })[0]).toContain('"we""ird"')
  })
  it("refuses a search aborted while the statement ran, with the abort reason", async () => {
    const controller = new AbortController()
    const reason = new Error("client went away")
    const port = createFullTextSearchPort("postgres", entity, async () => { controller.abort(reason); return [] }, { portKey: "docs", fields: ["title", "body"] })
    await expect(port.search({ ...request, signal: controller.signal })).rejects.toBe(reason)
  })
  it("returns the hit shape: string key, finite score, no fields, the requested consistency", async () => {
    const port = createFullTextSearchPort("postgres", entity, async () => [{ id: 5, score: "2.5" }], { portKey: "docs", fields: ["title", "body"] })
    expect(await port.search(request)).toEqual({ hits: [{ id: "5", score: 2.5, fields: {} }], consistency: "strong" })
    expect(port.capability).toMatchObject({ portKey: "docs", maxResults: 100, maxQueryBytes: 4096, consistency: ["strong"] })
    expect(createFullTextSearchPort("postgres", entity, async () => [], { portKey: "docs", fields: ["title"], maxResults: 5, maxQueryBytes: 9 }).capability).toMatchObject({ maxResults: 5, maxQueryBytes: 9 })
  })
})

describe("adapter ports read each driver's result shape", () => {
  const rows = [{ id: "a", score: 1 }]
  it("node-postgres ({ rows }), mysql2 ([rows, fields]) and D1 (rows)", async () => {
    const pg = createPgFullTextSearchPort({ execute: async () => ({ rows }) }, entity, { portKey: "p", fields: ["title", "body"] })
    expect((await pg.search(request)).hits.map((h) => h.id)).toEqual(["a"])
    const pgArray = createPgFullTextSearchPort({ execute: async () => rows }, entity, { portKey: "p", fields: ["title", "body"] })
    expect((await pgArray.search(request)).hits).toHaveLength(1)
    const my = createMySqlFullTextSearchPort({ execute: async () => [rows, []] }, entity, { portKey: "p", fields: ["title", "body"] })
    expect((await my.search(request)).hits.map((h) => h.id)).toEqual(["a"])
    const d1 = createD1FullTextSearchPort({ all: async (query: SQL) => /sqlite_master/.test(dialect.sqlToQuery(query).sql) ? [{ name: "docs_fts" }] : rows }, entity, { portKey: "p", fields: ["title", "body"] })
    expect((await d1.search(request)).hits.map((h) => h.id)).toEqual(["a"])
    const nothing = createPgFullTextSearchPort({ execute: async () => null }, entity, { portKey: "p", fields: ["title", "body"] })
    expect((await nothing.search(request)).hits).toEqual([])
  })
})

describe("driver rows and per-adapter statements", () => {
  it("reads every shape a driver returns and nothing else", () => {
    const rows = [{ id: "a" }]
    expect(driverRows(rows)).toBe(rows)
    expect(driverRows([rows, []])).toBe(rows)
    expect(driverRows({ rows })).toBe(rows)
    expect(driverRows([[], []])).toEqual([])
    expect(driverRows({ rows: "x" })).toEqual([])
    expect(driverRows(undefined)).toEqual([])
    expect(driverRows(null)).toEqual([])
  })
  it("refuses a dialect it does not know", () => {
    expect(() => fullTextSearchIndexSql("oracle" as never, entity, { fields: ["title"] })).toThrow('does not support the "oracle" dialect')
    expect(() => prefixSearchIndexSql("" as never, entity, { fields: ["title"] })).toThrow("dialect")
    expect(() => createFullTextSearchPort("" as never, entity, async () => [], { portKey: "p", fields: ["title"] })).toThrow("dialect")
  })
  it("each adapter emits its own dialect", () => {
    expect(pgFullTextIndexSql(entity, { fields: ["title"] })[0]).toContain("USING GIN")
    expect(mySqlFullTextIndexSql(entity, { fields: ["title"] })[0]).toContain("CREATE FULLTEXT INDEX")
    expect(d1FullTextIndexSql(entity, { fields: ["title"] })[0]).toContain("USING fts5")
    expect(pgPrefixSearchIndexSql(entity, { fields: ["title"] })[0]).toContain("text_pattern_ops")
    expect(mySqlPrefixSearchIndexSql(entity, { fields: ["title"] })[0]).toContain("(191)")
    expect(d1PrefixSearchIndexSql(entity, { fields: ["title"] })[0]).toBe('CREATE INDEX IF NOT EXISTS "docs_title_prefix_idx" ON "docs" ("title");')
  })
})
