import { describe, expect, it } from "vitest"
import { pgTable, text } from "drizzle-orm/pg-core"
import { PgDialect } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { createFullTextSearchPort, fts5MatchExpression, fullTextSearchIndexSql, prefixSearchIndexSql, type FullTextDialect } from "../fullTextSearch"
import { prefixUpperBound } from "../predicateCompiler"

const docs = pgTable("docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title"), body: text("body") })
const entity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const dialect = new PgDialect()

function harness(kind: FullTextDialect, rows: Record<string, unknown>[] = [], options: Record<string, unknown> = {}, probe: (q: string) => Record<string, unknown>[] = () => [{ present: 1 }]) {
  const seen: Array<{ sql: string; params: unknown[] }> = []
  const run = async (query: SQL) => {
    const built = dialect.sqlToQuery(query)
    seen.push({ sql: built.sql, params: built.params })
    return /pragma_module_list|sqlite_master/.test(built.sql) ? probe(built.sql) : rows
  }
  const port = createFullTextSearchPort(kind, entity, run, { portKey: "docs", fields: ["title", "body"], ...options })
  return { port, seen }
}
const request = (over: Record<string, unknown> = {}) => ({ scope: { kind: "tenant" as const, tenantId: "t1" }, text: "alpha beta", fields: ["title", "body"], limit: 10, consistency: "strong" as const, ...over })

describe("full-text index statements", () => {
  it("emits one GIN index over the document the query spells (PostgreSQL)", () => {
    expect(fullTextSearchIndexSql("postgres", entity, { fields: ["title", "body"] })).toEqual([
      `CREATE INDEX IF NOT EXISTS "docs_title_body_fts_idx" ON "docs" USING GIN (to_tsvector('simple', coalesce("title"::text, '') || ' ' || coalesce("body"::text, '')));`,
    ])
  })
  it("emits a FULLTEXT index (MySQL) and an external-content FTS5 table with its triggers (SQLite)", () => {
    expect(fullTextSearchIndexSql("mysql", entity, { fields: ["title", "body"] })).toEqual(["CREATE FULLTEXT INDEX `docs_title_body_ft_idx` ON `docs` (`title`, `body`);"])
    const sqlite = fullTextSearchIndexSql("sqlite", entity, { fields: ["title"] })
    expect(sqlite[0]).toContain("USING fts5(\"title\", content=\"docs\", content_rowid='rowid')")
    expect(sqlite).toHaveLength(5)
    expect(sqlite.at(-1)).toContain("'rebuild'")
  })
  it("refuses unknown fields, duplicates and an unsafe configuration name", () => {
    expect(() => fullTextSearchIndexSql("postgres", entity, { fields: ["nope"] })).toThrow("not a column")
    expect(() => fullTextSearchIndexSql("postgres", entity, { fields: ["title", "title"] })).toThrow(ConfigurationError)
    expect(() => fullTextSearchIndexSql("postgres", entity, { fields: [] })).toThrow(ConfigurationError)
    expect(() => fullTextSearchIndexSql("postgres", entity, { fields: ["title"], pgConfig: "simple'); drop" })).toThrow("invalid PostgreSQL configuration")
  })
  it("emits a pattern-ops index per prefix column on PostgreSQL", () => {
    expect(prefixSearchIndexSql("postgres", entity, { fields: ["title"] })).toEqual([`CREATE INDEX IF NOT EXISTS "docs_title_prefix_idx" ON "docs" ("title" text_pattern_ops);`])
    expect(prefixSearchIndexSql("sqlite", entity, { fields: ["title"] })[0]).toContain('ON "docs" ("title")')
  })
})

describe("the search port", () => {
  it("binds the text and the tenant, never splices them into the statement (PostgreSQL)", async () => {
    const { port, seen } = harness("postgres", [{ id: "d1", score: "0.5" }], { tenantField: "tenantId" })
    const result = await port.search(request({ text: "x'); drop table docs;--" }))
    expect(result.hits).toEqual([{ id: "d1", score: 0.5, fields: {} }])
    expect(seen[0]!.sql).not.toContain("drop table")
    expect(seen[0]!.sql).toContain('"tenant_id" = $')
    expect(seen[0]!.params).toEqual(expect.arrayContaining(["x'); drop table docs;--", "t1", 10]))
  })
  it("matches against the index columns (MySQL) and the FTS5 table (SQLite)", async () => {
    const my = harness("mysql", [])
    await my.port.search(request())
    expect(my.seen[0]!.sql).toContain("MATCH(`title`, `body`) AGAINST")
    const lite = harness("sqlite", [{ id: "d2", score: 1.5 }], { tenantField: "tenantId" })
    const hits = await lite.port.search(request())
    expect(hits.hits[0]).toMatchObject({ id: "d2", score: 1.5 })
    expect(lite.seen.at(-1)!.params).toEqual(expect.arrayContaining(['"alpha" "beta"', "t1"]))
  })
  it("hands MySQL only words, so punctuation the parser refuses never reaches it", async () => {
    const { port, seen } = harness("mysql", [])
    await port.search(request({ text: "alpha* -beta (gamma)" }))
    expect(seen[0]!.params[0]).toBe("alpha   beta  gamma ")
    await port.search(request({ text: "*" }))
    expect(seen).toHaveLength(1)
  })
  it("refuses a field set other than the one the index covers, instead of matching a different set", async () => {
    const { port } = harness("postgres")
    await expect(port.search(request({ fields: ["title"] }))).rejects.toThrow("can search only all of them")
  })
  it("refuses a field the capability does not declare searchable, and any filter or sort", async () => {
    const { port } = harness("postgres")
    await expect(port.search(request({ fields: ["secret"] }))).rejects.toThrow(ValidationError)
    await expect(port.search(request({ filter: { tenantId: "t2" } }))).rejects.toThrow("not authorized")
    await expect(port.search(request({ sort: [{ field: "title", direction: "asc" }] }))).rejects.toThrow("not authorized")
  })
  it("fails closed on a tenant-scoped port without a tenant scope, and keeps its tenant clause for every scope it accepts", async () => {
    const { port, seen } = harness("postgres", [], { tenantField: "tenantId" })
    await expect(port.search(request({ scope: { kind: "platform", platformKey: "p" } }))).rejects.toThrow("tenant-scoped")
    await port.search(request({ scope: { kind: "tenant", tenantId: "t9" } }))
    expect(seen.at(-1)!.params).toContain("t9")
  })
  it("returns nothing, without a statement, for blank text", async () => {
    const { port, seen } = harness("postgres")
    expect((await port.search(request({ text: "   " }))).hits).toEqual([])
    expect(seen).toHaveLength(0)
  })
  it("refuses on SQLite without the FTS table, naming the fix, and never scans", async () => {
    const noTable = harness("sqlite", [], {}, () => [])
    await expect(noTable.port.search(request())).rejects.toThrow(/has no FTS5 table "docs_fts"\. Fix: create it with fullTextSearchIndexSql/)
    expect(noTable.seen).toHaveLength(1)
    expect(noTable.seen[0]!.sql).toContain("sqlite_master")
  })
  it("refuses on a SQLite built without FTS5, naming the fix", async () => {
    const run = async (query: SQL) => { if (dialect.sqlToQuery(query).sql.includes("sqlite_master")) return [{ name: "docs_fts" }]; throw new Error("no such module: fts5") }
    const port = createFullTextSearchPort("sqlite", entity, run, { portKey: "docs", fields: ["title", "body"] })
    await expect(port.search(request())).rejects.toThrow(/does not provide it\. Fix: use a "prefix" or "contains" searchStrategy/)
    const other = createFullTextSearchPort("sqlite", entity, async (query) => { if (dialect.sqlToQuery(query).sql.includes("sqlite_master")) return [{ name: "docs_fts" }]; throw new Error("disk I/O error") }, { portKey: "docs", fields: ["title", "body"] })
    await expect(other.search(request())).rejects.toThrow("disk I/O error")
  })
  it("refuses a missing port key and an unknown tenant field", () => {
    expect(() => createFullTextSearchPort("postgres", entity, async () => [], { portKey: " ", fields: ["title"] })).toThrow("portKey")
    expect(() => createFullTextSearchPort("postgres", entity, async () => [], { portKey: "p", fields: ["title"], tenantField: "nope" })).toThrow("tenant field")
  })
})

describe("FTS5 match text and the SQLite prefix bound", () => {
  it("quotes every word so operators, columns and quotes in the text are plain text", () => {
    expect(fts5MatchExpression('a OR "b" title:c NEAR(d)')).toBe('"a" "OR" """b""" "title:c" "NEAR(d)"')
    expect(fts5MatchExpression("  \n ")).toBe("")
  })
  it("bounds a prefix by the next code point", () => {
    expect(prefixUpperBound("ab")).toBe("ac")
    expect(prefixUpperBound("a\u{10FFFF}")).toBe("b")
    expect(prefixUpperBound("\u{10FFFF}")).toBeUndefined()
    expect(prefixUpperBound("\ud7ff")).toBe("\ue000")
    expect(prefixUpperBound("a\ud800")).toBeUndefined()
  })
})
