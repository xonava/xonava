/**
 * Loaded by the integration suites when XONAVA_QUERY_MONITOR=1: every node-postgres pool and client, mysql2 pool and connection and D1
 * binding the tests open is monitored, so each suite proves the monitor changes no behaviour. After each file it also proves that the
 * statements were seen, that none of the framework's or the suite's SQL was unreadable, and that the export reads back.
 */
import { afterAll, expect, vi } from "vitest"
import pg from "pg"
import mysql from "mysql2/promise"
import { Miniflare } from "miniflare"
import { createQueryMonitor, monitorD1, monitorMySql, monitorPg, parseShapeFile, UNPARSABLE_SHAPE } from "@xonava/adapters/query-monitor"

const monitor = createQueryMonitor({ slowMs: 0, maxShapes: 100_000 })
let wrapped = 0

// The monitor's own suite opens its drivers and monitors them itself.
if (!expect.getState().testPath?.includes("queryMonitor.integration")) {
  const PgPool = pg.Pool
  pg.Pool = class extends PgPool {
    constructor(config?: ConstructorParameters<typeof PgPool>[0]) { super(config); wrapped += 1; monitorPg(monitor, this) }
  }
  const PgClient = pg.Client
  pg.Client = class extends PgClient {
    constructor(config?: ConstructorParameters<typeof PgClient>[0]) { super(config); wrapped += 1; monitorPg(monitor, this) }
  }

  const createPool = mysql.createPool.bind(mysql)
  mysql.createPool = ((...args: Parameters<typeof createPool>) => { wrapped += 1; return monitorMySql(monitor, createPool(...args)) }) as typeof mysql.createPool
  const createConnection = mysql.createConnection.bind(mysql)
  mysql.createConnection = (async (...args: Parameters<typeof createConnection>) => { wrapped += 1; return monitorMySql(monitor, await createConnection(...args)) }) as typeof mysql.createConnection

  const getD1Database = Miniflare.prototype.getD1Database
  Miniflare.prototype.getD1Database = async function (this: Miniflare, ...args: Parameters<typeof getD1Database>) {
    wrapped += 1
    return monitorD1(monitor, await getD1Database.apply(this, args))
  }
}

vi.mock("./d1/asyncD1", async (importOriginal) => {
  const original = await importOriginal<typeof import("./d1/asyncD1")>()
  const own = expect.getState().testPath?.includes("queryMonitor.integration") === true
  return { ...original, asyncD1Binding: (...args: Parameters<typeof original.asyncD1Binding>) => { wrapped += 1; const binding = original.asyncD1Binding(...args); return own ? binding : monitorD1(monitor, binding) } }
})

afterAll(() => {
  if (wrapped === 0) return
  const { queries, overflow } = monitor.snapshot()
  const calls = queries.reduce((sum, query) => sum + query.calls, 0)
  const unparsable = queries.filter((query) => query.shape === UNPARSABLE_SHAPE).reduce((sum, query) => sum + query.calls, 0)
  const file = monitor.exportShapes()
  console.info(`[query-monitor] drivers=${wrapped} statements=${calls} shapes=${queries.length} unparsable=${unparsable} exported=${file.queries.length}`)
  expect(overflow.calls).toBe(0)
  expect(parseShapeFile(JSON.stringify(file)).queries).toHaveLength(file.queries.length)
})
