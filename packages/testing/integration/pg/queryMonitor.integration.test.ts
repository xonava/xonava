import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { createPgInspector, runExplainShapes } from "@xonava/adapters/cli"
import { createQueryMonitor, monitorPg, parseShapeFile, type QueryMonitor } from "@xonava/adapters/query-monitor"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "query_monitor_it"
const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const pools: pg.Pool[] = []

/** A pool of one connection, so a second caller has to queue for it. */
function monitored(): { monitor: QueryMonitor; pool: pg.Pool } {
  const monitor = createQueryMonitor({ slowMs: 0 })
  const pool = monitorPg(monitor, new pg.Pool({ connectionString: pgCertificationUrl(), max: 1 }))
  pools.push(pool)
  return { monitor, pool }
}
const shapes = (monitor: QueryMonitor) => monitor.snapshot().queries.map((query) => [query.scope.key, query.shape, query.calls, query.errors, query.rows])

beforeAll(async () => {
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await admin.query(`CREATE SCHEMA ${SCHEMA}`)
  await admin.query(`CREATE TABLE ${SCHEMA}.orders (id int PRIMARY KEY, status text NOT NULL, total int NOT NULL)`)
  await admin.query(`INSERT INTO ${SCHEMA}.orders SELECT g, CASE WHEN g % 100 = 0 THEN 'open' ELSE 'done' END, g FROM generate_series(1, 5000) g`)
  await admin.query(`ANALYZE ${SCHEMA}.orders`)
})

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()))
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await admin.end()
})

describe("monitorPg on a real pool", () => {
  it("returns the same results and errors through promises, callbacks, prepared names and query objects", async () => {
    const { monitor, pool } = monitored()
    const text = `SELECT id FROM ${SCHEMA}.orders WHERE id <= $1 ORDER BY id`
    expect((await pool.query(text, [2])).rows).toEqual((await admin.query(text, [2])).rows)
    expect(await new Promise((resolve, reject) => pool.query(text, [3], (error, result) => error ? reject(error) : resolve(result.rowCount)))).toBe(3)
    const client = await pool.connect()
    try {
      expect((await client.query({ name: "first", text, values: [1], rowMode: "array" })).rows).toEqual([[1]])
      expect((await client.query({ name: "first", values: [2], rowMode: "array" } as never) as unknown as pg.QueryArrayResult).rows).toEqual([[1], [2]])
      const streamed: unknown[] = []
      await new Promise<void>((resolve, reject) => {
        const query = client.query(new pg.Query(`SELECT id FROM ${SCHEMA}.orders WHERE id <= 4`))
        query.on("row", (row) => streamed.push(row)).on("end", () => resolve()).on("error", reject)
      })
      expect(streamed).toHaveLength(4)
      await expect(client.query("SELECT 1 / 0")).rejects.toMatchObject({ code: "22012" })
    } finally { client.release() }
    expect(pool).toBeInstanceOf(pg.Pool)
    expect(monitor.snapshot().queries.map((query) => [query.shape, query.calls, query.errors, query.rows])).toEqual([
      [`SELECT id FROM ${SCHEMA}.orders WHERE id <= ? ORDER BY id`, 4, 0, 8],
      [`SELECT id FROM ${SCHEMA}.orders WHERE id <= ?`, 1, 0, 4],
      ["SELECT ? / ?", 1, 1, 0],
    ])
  })

  it("attributes each caller's statements to it, also when they queue for a connection", async () => {
    const { monitor, pool } = monitored()
    await Promise.all(["a", "b", "c"].map((key) => monitor.runWithin({ kind: "operation", key }, async () => {
      await pool.query("SELECT pg_sleep(0.02)")
      await new Promise<void>((resolve, reject) => pool.query("SELECT 1", (error) => error ? reject(error) : resolve()))
    })))
    expect(monitor.snapshot().queries.map((query) => `${query.scope.key} ${query.calls}`).sort()).toEqual(["a 1", "a 1", "b 1", "b 1", "c 1", "c 1"])
  })

  it("keeps drizzle transactions, rollback and the statement timeout as they were", async () => {
    const { monitor, pool } = monitored()
    const db = drizzle(pool)
    const provider = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } })
    const failure = new Error("undo")
    await expect(db.transaction(async (tx) => { await tx.execute(sql.raw(`DELETE FROM ${SCHEMA}.orders WHERE id = 1`)); throw failure })).rejects.toBe(failure)
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.orders WHERE id = 1`)).rows[0].n).toBe(1)
    await expect(provider.runInTransaction(async () => "done", { timeoutMs: 1000 })).resolves.toBe("done")
    await expect(db.transaction(async (tx) => { await tx.execute(sql.raw("SET LOCAL statement_timeout = 20")); await tx.execute(sql`select pg_sleep(1)`) })).rejects.toMatchObject({ cause: { code: "57014" } })
    expect(pool.totalCount).toBe(1)
    expect(pool.idleCount).toBe(1)
    expect(shapes(monitor)).toContainEqual(["unattributed", "select pg_sleep(?)", 1, 1, 0])
  })

  it("names the route that needs an index from the exported shapes, and runs nothing", async () => {
    const { monitor, pool } = monitored()
    await monitor.runWithin({ kind: "http", key: "GET /orders" }, () => pool.query(`SELECT id FROM ${SCHEMA}.orders WHERE (status = $1) ORDER BY total`, ["open"]))
    await monitor.runWithin({ kind: "http", key: "PATCH /orders/:id" }, () => pool.query(`UPDATE ${SCHEMA}.orders SET total = total WHERE status = $1`, ["open"]))
    await monitor.runWithin({ kind: "job", key: "count" }, () => pool.query(`SELECT count(*) FROM ${SCHEMA}.orders WHERE id = $1`, [1]))
    const file = parseShapeFile(JSON.stringify(monitor.exportShapes()))
    const before = (await admin.query(`SELECT xmin::text FROM ${SCHEMA}.orders WHERE id = 100`)).rows
    const report = await runExplainShapes({ inspector: createPgInspector(admin), file, slowMs: 0, minRows: 1000 })
    expect(report.queries.flatMap((query) => query.message === undefined ? [] : [[query.shape, query.message]])).toEqual([])
    const found = report.queries.filter((query) => query.status === "full-scan")
    expect(found.map((query) => query.scope.key).sort()).toEqual(["GET /orders", "PATCH /orders/:id"])
    expect(found.find((query) => query.scope.key === "GET /orders")!.findings[0]!.suggestion).toMatchObject({ filterColumns: ["status"], orderColumns: ["total"] })
    expect((await admin.query(`SELECT xmin::text FROM ${SCHEMA}.orders WHERE id = 100`)).rows).toEqual(before)
    expect((await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1", [SCHEMA])).rows).toHaveLength(1)
  })
})
