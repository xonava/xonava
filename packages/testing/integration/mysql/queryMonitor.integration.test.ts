import mysql from "mysql2/promise"
import mysqlCallback from "mysql2"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { sql } from "drizzle-orm"
import { createMySqlInspector, runExplainShapes } from "@xonava/adapters/cli"
import { createQueryMonitor, monitorMySql, parseShapeFile, type QueryMonitor } from "@xonava/adapters/query-monitor"
import { mysqlCertificationUrl } from "./database.js"

const TABLE = "query_monitor_it_orders"
const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
const pools: mysql.Pool[] = []

/** A pool of one connection, so a second caller has to queue for it. */
function monitored(): { monitor: QueryMonitor; pool: mysql.Pool } {
  const monitor = createQueryMonitor({ slowMs: 0 })
  const pool = monitorMySql(monitor, mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 }))
  pools.push(pool)
  return { monitor, pool }
}
const rows = (monitor: QueryMonitor) => monitor.snapshot().queries.map((query) => [query.shape, query.calls, query.errors, query.rows])

beforeAll(async () => {
  await admin.query(`DROP TABLE IF EXISTS ${TABLE}`)
  await admin.query(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, status varchar(20) NOT NULL, total int NOT NULL)`)
  await admin.query(`INSERT INTO ${TABLE} (id, status, total) VALUES ?`, [Array.from({ length: 3000 }, (_, i) => [i + 1, i % 100 === 0 ? "open" : "done", i])])
  await admin.query(`ANALYZE TABLE ${TABLE}`)
})

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()))
  await admin.query(`DROP TABLE IF EXISTS ${TABLE}`)
  await admin.end()
})

describe("monitorMySql on a real pool", () => {
  it("returns the same results and errors through query, execute, a transaction and a stream", async () => {
    const { monitor, pool } = monitored()
    const text = `SELECT id FROM ${TABLE} WHERE id <= ? ORDER BY id`
    expect((await pool.query(text, [2]))[0]).toEqual((await admin.query(text, [2]))[0])
    expect((await pool.execute(text, [2]))[0]).toEqual((await admin.execute(text, [2]))[0])
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      const [updated] = await connection.query<mysql.ResultSetHeader>(`UPDATE ${TABLE} SET total = total WHERE id <= ?`, [3])
      expect(updated.affectedRows).toBe(3)
      await connection.rollback()
      await expect(connection.execute(`INSERT INTO ${TABLE} (id, status, total) VALUES (?, ?, ?)`, [1, "x", 1])).rejects.toMatchObject({ code: "ER_DUP_ENTRY" })
      await expect(connection.execute("SELECT nothing FROM nowhere")).rejects.toMatchObject({ code: "ER_NO_SUCH_TABLE" })
      const streamed: unknown[] = []
      for await (const row of (connection as unknown as { connection: mysqlCallback.Connection }).connection.query(`SELECT id FROM ${TABLE} WHERE id <= 4`).stream()) streamed.push(row)
      expect(streamed).toHaveLength(4)
    } finally { connection.release() }
    expect(rows(monitor)).toEqual([
      [`SELECT id FROM ${TABLE} WHERE id <= ? ORDER BY id`, 2, 0, 4],
      ["START TRANSACTION", 1, 0, 0],
      [`UPDATE ${TABLE} SET total = total WHERE id <= ?`, 1, 0, 3],
      ["ROLLBACK", 1, 0, 0],
      [`INSERT INTO ${TABLE} (id, status, total) VALUES (?+)`, 1, 1, 0],
      ["SELECT nothing FROM nowhere", 1, 1, 0],
      [`SELECT id FROM ${TABLE} WHERE id <= ?`, 1, 0, 4],
    ])
  })

  it("monitors a callback pool and a single connection, and drizzle transactions roll back", async () => {
    const monitor = createQueryMonitor({ slowMs: 0 })
    const callback = monitorMySql(monitor, mysqlCallback.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 }))
    expect(await new Promise((resolve, reject) => callback.query("SELECT 1 AS n", (error, result) => error ? reject(error) : resolve(result)))).toEqual([{ n: 1 }])
    await new Promise((resolve) => callback.end(resolve))
    const single = monitorMySql(monitor, await mysql.createConnection({ uri: mysqlCertificationUrl() }))
    await single.query("SELECT 2")
    await single.end()
    const { pool } = { pool: monitorMySql(monitor, mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })) }
    pools.push(pool)
    const db = drizzle(pool)
    const failure = new Error("undo")
    await expect(db.transaction(async (tx) => { await tx.execute(sql.raw(`DELETE FROM ${TABLE} WHERE id = 1`)); throw failure })).rejects.toBe(failure)
    expect(((await admin.query(`SELECT count(*) AS n FROM ${TABLE} WHERE id = 1`))[0] as Array<{ n: number }>)[0]!.n).toBe(1)
    expect(monitor.snapshot().queries.map((query) => query.shape)).toEqual(["SELECT ? AS n", "SELECT ?", "begin", `DELETE FROM ${TABLE} WHERE id = ?`, "rollback"])
  })

  it("attributes each caller's statements to it, also when they queue for the connection", async () => {
    const { monitor, pool } = monitored()
    await Promise.all(["a", "b", "c"].map((key) => monitor.runWithin({ kind: "operation", key }, async () => {
      await pool.query("SELECT SLEEP(0.02)")
      await pool.execute("SELECT 1")
    })))
    expect(monitor.snapshot().queries.map((query) => `${query.scope.key} ${query.calls}`).sort()).toEqual(["a 1", "a 1", "b 1", "b 1", "c 1", "c 1"])
  })

  it("names the route that needs an index from the exported shapes, and runs nothing", async () => {
    const { monitor, pool } = monitored()
    await monitor.runWithin({ kind: "http", key: "GET /orders" }, () => pool.query(`SELECT id FROM ${TABLE} WHERE status = ? ORDER BY total LIMIT ?`, ["open", 10]))
    await monitor.runWithin({ kind: "http", key: "DELETE /orders" }, async () => { await pool.query(`DELETE FROM ${TABLE} WHERE status = ?`, ["none"]) })
    const file = parseShapeFile(JSON.stringify(monitor.exportShapes()))
    const report = await runExplainShapes({ inspector: createMySqlInspector(admin), file, slowMs: 0, minRows: 1000 })
    expect(report.errors).toBe(0)
    expect(report.queries.map((query) => [query.scope.key, query.status]).sort()).toEqual([["DELETE /orders", "full-scan"], ["GET /orders", "full-scan"]])
    expect(report.queries.find((query) => query.scope.key === "GET /orders")!.findings[0]!.suggestion).toMatchObject({ filterColumns: ["status"], orderColumns: ["total"] })
    expect(((await admin.query(`SELECT count(*) AS n FROM ${TABLE}`))[0] as Array<{ n: number }>)[0]!.n).toBe(3000)
  })
})
