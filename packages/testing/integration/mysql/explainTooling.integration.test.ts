import mysql from "mysql2/promise"
import { afterAll, beforeAll } from "vitest"
import { createMySqlInspector } from "@xonava/adapters/cli"
import { applyShippedMySqlMigrations } from "./frameworkMigrations.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { defineExplainToolingScenarios } from "../shared/explainTooling.js"

const DATABASE = uniqueMySqlDatabase("explain")
const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
let pool: mysql.Pool
const received: string[] = []
const recording = { getConnection: async () => { const connection = await pool.getConnection(); return { query: async (text: string, values?: unknown[]) => { received.push(text); return connection.query(text, values) }, release: () => connection.release() } } }

beforeAll(async () => {
  await admin.query(`CREATE DATABASE \`${DATABASE}\``)
  pool = mysql.createPool({ uri: mysqlCertificationUrl(), database: DATABASE, connectionLimit: 4 })
  await applyShippedMySqlMigrations(pool)
})
afterAll(async () => { await pool?.end(); await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin.end() })

defineExplainToolingScenarios({
  label: "mysql", inspector: createMySqlInspector(recording as never), statements: () => received, placeholder: "?", migrationDialect: "mysql",
  exec: async (sql) => { await pool.query(sql) },
  count: async (table) => Number(((await pool.query(`SELECT COUNT(*) AS n FROM ${table}`))[0] as { n: number }[])[0]!.n),
  create: async (table) => { await pool.query(`DROP TABLE IF EXISTS ${table}`); await pool.query(`CREATE TABLE ${table} (id VARCHAR(40) PRIMARY KEY, status VARCHAR(20) NOT NULL, owner VARCHAR(40) NOT NULL) ENGINE=InnoDB`) },
  seed: async (table, rows) => { const c = await pool.getConnection(); try { await c.query("SET SESSION cte_max_recursion_depth = 100000"); await c.query(`INSERT INTO ${table} WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < ${rows}) SELECT CONCAT('r', g), IF(g % 100 = 0, 'open', 'closed'), CONCAT('u', g) FROM s`) } finally { c.release() } await pool.query(`ANALYZE TABLE ${table}`) },
  analyze: async () => { for (const table of ["explain_big", "explain_small", "explain_rw"]) await pool.query(`ANALYZE TABLE ${table}`).catch(() => undefined) },
  dropIndex: async (name) => { const [rows] = await pool.query("SELECT table_name AS t FROM information_schema.statistics WHERE table_schema = DATABASE() AND index_name = ? LIMIT 1", [name]); await pool.query(`DROP INDEX \`${name}\` ON \`${(rows as { t: string }[])[0]!.t}\``) },
})
