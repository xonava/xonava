import pg from "pg"
import { getTableColumns } from "drizzle-orm"
import { pgSchema, pgTable, text } from "drizzle-orm/pg-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { checkDeclaredIndexes, checkFrameworkIndexes, createPgInspector, declaredIndexTargets, frameworkIndexTargets, presentIndexes } from "@xonava/adapters/cli"
import { runExplain } from "@xonava/adapters/explain"
import { pgCursorSortIndexSql } from "@xonava/adapters/drizzle-pg"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineExplainToolingScenarios } from "../shared/explainTooling.js"

const SCHEMA = "df_explain_tooling"
const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const received: string[] = []
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2, options: `-c search_path=${SCHEMA}` })
const recording = { connect: async () => { const client = await pool.connect(); return { query: async (text: string, values?: unknown[]) => { received.push(text); return client.query(text, values) }, release: () => client.release() } } }

beforeAll(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(admin, SCHEMA) })
afterAll(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end(); await admin.end() })

defineExplainToolingScenarios({
  label: "postgres", inspector: createPgInspector(recording as never), statements: () => received, placeholder: "$1", migrationDialect: "postgres",
  exec: async (sql) => { await pool.query(sql) },
  count: async (table) => Number((await admin.query(`SELECT count(*) AS n FROM ${SCHEMA}.${table}`)).rows[0].n),
  create: async (table) => { await pool.query(`DROP TABLE IF EXISTS ${table}; CREATE TABLE ${table} (id text PRIMARY KEY, status text NOT NULL, owner text NOT NULL)`) },
  seed: async (table, rows) => { await pool.query(`INSERT INTO ${table} SELECT 'r' || g, CASE WHEN g % 100 = 0 THEN 'open' ELSE 'closed' END, 'u' || g FROM generate_series(1, ${rows}) g`); await pool.query(`ANALYZE ${table}`) },
  analyze: async () => { await pool.query("ANALYZE") },
  dropIndex: async (name) => { await pool.query(`DROP INDEX ${SCHEMA}.${name}`) },
})

describe("doctor looks indexes up in the schema of their table (postgres)", () => {
  const OTHER = "df_explain_elsewhere"
  // This connection's search path holds neither the framework's schema nor the application's.
  const elsewhere = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2, options: "-c search_path=public" })
  const inspector = createPgInspector(elsewhere as never)
  const columns = () => ({ id: text("id").primaryKey(), title: text("title").notNull() })
  const entityOf = (table: ReturnType<typeof pgTable<string, ReturnType<typeof columns>>>) => ({ definition: { name: "Elsewhere", pagination: { strategy: "cursor" as const, uniqueFields: ["id"] } }, table, columnMap: getTableColumns(table) as never })
  const qualified = entityOf(pgSchema(OTHER).table("elsewhere_items", columns()) as never)
  const unqualified = entityOf(pgTable("elsewhere_items", columns()))
  beforeAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS ${OTHER} CASCADE`)
    await admin.query(`CREATE SCHEMA ${OTHER}`)
    await admin.query(`CREATE TABLE ${OTHER}.elsewhere_items (id text PRIMARY KEY, title text NOT NULL)`)
    for (const statement of pgCursorSortIndexSql(qualified)) await admin.query(statement)
  })
  afterAll(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${OTHER} CASCADE`); await elsewhere.end() })

  it("finds a declared index on a table outside the search path, named with its schema or found by it", async () => {
    for (const entity of [qualified, unqualified]) {
      const input = { inspector, cursorEntities: [entity], searches: [] }
      const names = await presentIndexes(inspector, declaredIndexTargets(input))
      expect(checkDeclaredIndexes(input, names).map((check) => check.status)).toEqual(["pass"])
    }
  })

  it("plans a declared query on a table outside the search path, and names the schema in the fix", async () => {
    await admin.query(`INSERT INTO ${OTHER}.elsewhere_items SELECT 'r' || g, 't' || g FROM generate_series(1, 200) g`)
    await admin.query(`ANALYZE ${OTHER}.elsewhere_items`)
    const report = await runExplain({ inspector, queries: [{ name: "by title", sql: `SELECT id FROM ${OTHER}.elsewhere_items WHERE title = $1`, params: ["t7"] }], minRows: 100 })
    expect(report).toMatchObject({ errors: 0, fullScans: 1 })
    expect(report.queries[0]!.findings[0]).toMatchObject({ table: "elsewhere_items", meaningful: true, suggestion: { statement: `CREATE INDEX "elsewhere_items_title_idx" ON "${OTHER}"."elsewhere_items" ("title");` } })
  })

  it("finds the framework's indexes in the configured schema, and stops finding one dropped there", async () => {
    const targets = frameworkIndexTargets("postgres", SCHEMA)
    const present = () => presentIndexes(inspector, targets)
    const before = await present()
    // The scenarios above dropped one index on purpose; every other one is found, although the search path does not hold the schema.
    expect(before.size).toBeGreaterThanOrEqual(targets.length - 1)
    const victim = targets.find((target) => before.has(target.name) && !target.name.endsWith("_pkey"))!
    await admin.query(`DROP INDEX ${SCHEMA}.${victim.name}`)
    expect((await present()).has(victim.name)).toBe(false)
    expect(checkFrameworkIndexes(inspector, await present())).toMatchObject({ status: "fail", detail: expect.stringContaining(victim.name) })
  })
})
