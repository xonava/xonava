import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text } from "drizzle-orm/pg-core"
import { createPgFullTextSearchPort, pgFullTextIndexSql, pgPrefixSearchIndexSql } from "@xonava/adapters/drizzle-pg"
import { defineFullTextSearchSuite, FULL_TEXT_ROWS } from "../shared/fullTextSearch.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "full_text_it"
const docs = pgSchema(SCHEMA).table("docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title").notNull(), body: text("body").notNull() })
const entity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const db = drizzle(pool)

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.docs(id text primary key, tenant_id text not null, title text not null, body text not null)`)
  for (const row of FULL_TEXT_ROWS) await pool.query(`INSERT INTO ${SCHEMA}.docs VALUES ($1,$2,$3,$4)`, [...row])
  for (const statement of [...pgFullTextIndexSql(entity, { fields: ["title", "body"] }), ...pgPrefixSearchIndexSql(entity, { fields: ["title"] })]) await pool.query(statement)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineFullTextSearchSuite("PostgreSQL", { port: (tenantField) => createPgFullTextSearchPort(db, entity, { portKey: "docs", fields: ["title", "body"], ...(tenantField ? { tenantField } : {}) }) })

describe("PostgreSQL search indexes", () => {
  it("serves the full-text query and a prefix match from their indexes", async () => {
    await pool.query(`SET enable_seqscan = off`)
    const full = await pool.query(`EXPLAIN SELECT id FROM ${SCHEMA}.docs WHERE to_tsvector('simple', coalesce("title"::text, '') || ' ' || coalesce("body"::text, '')) @@ plainto_tsquery('simple', 'alpha')`)
    expect(full.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("docs_title_body_fts_idx")
    const prefix = await pool.query(`EXPLAIN SELECT id FROM ${SCHEMA}.docs WHERE title LIKE 'alp%'`)
    expect(prefix.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("docs_title_prefix_idx")
    await pool.query(`RESET enable_seqscan`)
  })
})
