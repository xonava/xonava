import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { createPgInspector } from "@xonava/adapters/cli"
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
