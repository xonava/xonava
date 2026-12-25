/**
 * Consumes one unit of a quota with an idempotency key through the shipped store, and stops for its parent to kill it: "inside" when
 * everything is written but not committed, "after" when it is committed and nobody has been told.
 */
import mysql from "mysql2/promise"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import pg from "pg"
import { DrizzleD1QuotaStore } from "../../adapters/src/drizzle-d1/drizzleQuotaStore"
import { DrizzleMySqlQuotaStore } from "../../adapters/src/drizzle-mysql/drizzleQuotaStore"
import { DrizzlePgQuotaStore } from "../../adapters/src/drizzle-pg/drizzleQuotaStore"

const [dialect, phase, target, request] = process.argv.slice(2) as [string, "inside" | "after", string, string]

async function stop(): Promise<never> {
  process.stdout.write("STOPPED\n")
  return new Promise<never>(() => { setInterval(() => undefined, 60_000) })
}

const consume = {
  async pg() {
    const client = new pg.Client({ connectionString: target })
    await client.connect()
    // One statement commits on its own, so the state before its commit is held open with an explicit transaction.
    if (phase === "inside") await client.query("BEGIN")
    await new DrizzlePgQuotaStore(client, "framework_test").consume(JSON.parse(request))
  },
  async mysql() {
    const pool = mysql.createPool({ uri: target, connectionLimit: 1 })
    const connect = pool.getConnection.bind(pool)
    if (phase === "inside") pool.getConnection = async () => Object.assign(await connect(), { commit: stop })
    await new DrizzleMySqlQuotaStore(pool).consume(JSON.parse(request))
  },
  async d1() {
    const mf = new Miniflare(convertV4MiniflareOptions({
      modules: true, script: "export default { fetch() { return new Response('quota') } }", compatibilityDate: "2025-09-01",
      d1Databases: { DB: "framework-certification" }, resourcePersistencePath: target,
    }))
    const db = await mf.getD1Database("DB")
    // A batch cannot be held open from outside, so "inside" stops with the batch prepared and not sent.
    const port = phase === "inside" ? { prepare: (sql: string) => db.prepare(sql), batch: stop } : db
    await new DrizzleD1QuotaStore(port as never).consume(JSON.parse(request))
  },
}[dialect]
if (consume === undefined) throw new Error(`unknown dialect ${dialect}`)
await consume()
await stop()
