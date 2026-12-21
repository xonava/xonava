import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { defineKeysetRowValueSuite, KEYSET_ROWS, type KeysetRowValueHarness } from "../shared/keysetRowValue.js"
import { mysqlCertificationUrl } from "./database.js"

const items = mysqlTable("keyset_items", { id: varchar("id", { length: 20 }).primaryKey(), grp: int("grp").notNull(), name: varchar("name", { length: 20 }).notNull() })
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })

beforeAll(async () => {
  const connection = await pool.getConnection()
  try {
    await connection.query("DROP TABLE IF EXISTS keyset_items")
    await connection.query("SET SESSION cte_max_recursion_depth = 100000")
    await connection.query("CREATE TABLE keyset_items (id VARCHAR(20) PRIMARY KEY, grp INT NOT NULL, name VARCHAR(20) NOT NULL, KEY keyset_items_idx (grp, name, id)) ENGINE=InnoDB")
    await connection.query(`INSERT INTO keyset_items WITH RECURSIVE s(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM s WHERE i < ${KEYSET_ROWS - 1})
SELECT CONCAT('r', LPAD(i, 6, '0')), i % 40, CONCAT('n', LPAD(i % 250, 4, '0')) FROM s`)
    await connection.query("ANALYZE TABLE keyset_items")
  } finally { connection.release() }
}, 60_000)
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS keyset_items"); await pool.end() })

/**
 * MySQL 8 plans `(grp, name, id) > (?, ?, ?)` as an index scan with a filter (no range), reading rows until the limit is met from the
 * start of the index, while the OR-of-AND form becomes a range scan from the boundary. So MySQL keeps the OR form (`rowValue: false`).
 */
const harness: KeysetRowValueHarness = {
  dialect: "mysql",
  db: drizzle(pool) as never,
  table: items as never,
  rowValue: false,
  run: async (query) => ((await pool.query({ sql: query.sql, values: query.params, rowsAsArray: true }))[0] as unknown[][]).map((row) => String(row[0])),
  explain: async (query) => {
    const [rows] = await pool.query(`EXPLAIN FORMAT=TREE ${query.sql}`, query.params)
    const plan = String((rows as Array<Record<string, unknown>>)[0]?.EXPLAIN)
    return { plan, usesIndex: /range scan on keyset_items using keyset_items_idx over/.test(plan) }
  },
}
defineKeysetRowValueSuite("MySQL", () => harness)
