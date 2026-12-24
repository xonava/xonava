import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { eq } from "drizzle-orm"
import { createD1Inspector, runExplainShapes } from "@xonava/adapters/cli"
import { createQueryMonitor, monitorD1, parseShapeFile, type QueryMonitor } from "@xonava/adapters/query-monitor"

const orders = sqliteTable("orders", { id: integer("id").primaryKey(), status: text("status").notNull(), total: integer("total").notNull() })
let mf: Miniflare
let raw: Awaited<ReturnType<Miniflare["getD1Database"]>>

function monitored(): { monitor: QueryMonitor; db: typeof raw } {
  const monitor = createQueryMonitor({ slowMs: 0 })
  return { monitor, db: monitorD1(monitor, raw) }
}
const rows = (monitor: QueryMonitor) => monitor.snapshot().queries.map((query) => [query.shape, query.calls, query.errors, query.rows])

beforeAll(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {}", compatibilityDate: "2025-09-01", d1Databases: { DB: "query-monitor" } }))
  raw = await mf.getD1Database("DB")
  await raw.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT NOT NULL, total INTEGER NOT NULL)")
  await raw.exec("WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 2000) INSERT INTO orders SELECT n, CASE WHEN n % 100 = 0 THEN 'open' ELSE 'done' END, n FROM g")
})
afterAll(async () => { await mf.dispose() })

describe("monitorD1 on a real binding", () => {
  it("returns the same results through every statement method and through drizzle", async () => {
    const { monitor, db } = monitored()
    const text = "SELECT id FROM orders WHERE id <= ?1 ORDER BY id"
    expect((await db.prepare(text).bind(2).all()).results).toEqual((await raw.prepare(text).bind(2).all()).results)
    expect(await db.prepare(text).bind(2).first("id")).toBe(1)
    expect(await db.prepare(text).bind(3).raw()).toEqual([[1], [2], [3]])
    expect((await db.prepare("UPDATE orders SET total = total WHERE id <= ?1").bind(4).run()).meta.changes).toBe(4)
    expect(await drizzle(db).select().from(orders).where(eq(orders.id, 5))).toEqual([{ id: 5, status: "done", total: 5 }])
    await expect(db.prepare("INSERT INTO orders VALUES (1, 'x', 1)").run()).rejects.toThrow("UNIQUE")
    expect(rows(monitor)).toEqual([
      ["SELECT id FROM orders WHERE id <= ? ORDER BY id", 3, 0, 6],
      ["UPDATE orders SET total = total WHERE id <= ?", 1, 0, 4],
      [`select ?, ?, ? from "orders" where "orders"."id" = ?`, 1, 0, 1],
      ["INSERT INTO orders VALUES (?+)", 1, 1, 0],
    ])
  })

  it("keeps a batch atomic, with the driver's own statements", async () => {
    const { monitor, db } = monitored()
    const insert = (id: number) => db.prepare("INSERT INTO orders VALUES (?1, 'new', 1)").bind(id)
    await expect(db.batch([insert(9001), insert(1)])).rejects.toThrow("UNIQUE")
    expect(await raw.prepare("SELECT count(*) AS n FROM orders WHERE id = 9001").first("n")).toBe(0)
    expect((await db.batch([insert(9001), insert(9002)])).map((result) => result.meta.changes)).toEqual([1, 1])
    const d1 = drizzle(db)
    await d1.batch([d1.delete(orders).where(eq(orders.id, 9001)), d1.delete(orders).where(eq(orders.id, 9002))])
    expect(await raw.prepare("SELECT count(*) AS n FROM orders").first("n")).toBe(2000)
    expect(rows(monitor)).toEqual([
      ["INSERT INTO orders VALUES (?+)", 4, 2, 2],
      [`delete from "orders" where "orders"."id" = ?`, 2, 0, 2],
    ])
  })

  it("names the route that needs an index from the exported shapes", async () => {
    const { monitor, db } = monitored()
    await monitor.runWithin({ kind: "http", key: "GET /orders" }, () => drizzle(db).select().from(orders).where(eq(orders.status, "open")).orderBy(orders.total).limit(10))
    const file = parseShapeFile(JSON.stringify(monitor.exportShapes()))
    const report = await runExplainShapes({ inspector: createD1Inspector(raw as never), file, slowMs: 0, minRows: 1000 })
    expect(report.errors).toBe(0)
    expect(report.queries[0]).toMatchObject({ scope: { kind: "http", key: "GET /orders" }, status: "full-scan" })
    expect(report.queries[0]!.findings[0]!.suggestion).toMatchObject({ filterColumns: ["status"], orderColumns: ["total"] })
  })
})
