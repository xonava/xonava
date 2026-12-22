import { afterAll, beforeAll } from "vitest"
import { createD1Inspector } from "@xonava/adapters/cli"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineExplainToolingScenarios } from "../shared/explainTooling.js"

let fixture: D1Fixture
const received: string[] = []
beforeAll(async () => { fixture = await openShippedD1Database() })
afterAll(async () => { await fixture?.close() })
const db = () => fixture.db as never as { prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<{ results?: unknown[] }>; run(): Promise<unknown> }; all(): Promise<{ results?: unknown[] }>; run(): Promise<unknown> } }
const recording = { prepare: (sql: string) => { received.push(sql); return db().prepare(sql) } }
const run = async (sql: string) => { await db().prepare(sql).run() }

defineExplainToolingScenarios({
  label: "d1", inspector: createD1Inspector(recording as never), statements: () => received, placeholder: "?", migrationDialect: "d1",
  exec: run,
  count: async (table) => Number(((await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).all()).results![0] as { n: number }).n),
  create: async (table) => { await run(`DROP TABLE IF EXISTS ${table}`); await run(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, status TEXT NOT NULL, owner TEXT NOT NULL)`) },
  seed: async (table, rows) => { await run(`INSERT INTO ${table} WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < ${rows}) SELECT 'r' || g, CASE WHEN g % 100 = 0 THEN 'open' ELSE 'closed' END, 'u' || g FROM s`); await run("ANALYZE") },
  analyze: async () => { await run("ANALYZE") },
  dropIndex: async (name) => { await run(`DROP INDEX ${name}`) },
})
