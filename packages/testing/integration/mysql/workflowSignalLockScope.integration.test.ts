import mysql from "mysql2/promise"
import type { Pool, PoolConnection } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"

const DATABASE = uniqueMySqlDatabase("signal_lock_scope")
const scope = { kind: "tenant", tenantId: "t1" } as const

/**
 * Regression: after migration 0009 dropped the primary key of workflow_signals, InnoDB promotes the seq unique key to the clustered index, and
 * `WHERE instance_id=? AND name=? AND consumed_at IS NULL ORDER BY seq LIMIT 1 FOR UPDATE` was planned as a scan of that clustered index with a
 * filter. A locking scan takes a lock on every row it passes, including the receipts of other instances, so concurrent deliveries and wait commits
 * of different instances deadlocked (error 1213, surfacing as a failed commit or delivery). The pending-receipt lock must stay inside its own
 * instance's receipts: a row lock held on another instance's receipt must not delay it.
 */
describe("MySQL workflow signal row locks", () => {
  let admin: Pool
  let pool: Pool
  let store: DrizzleMySqlWorkflowStore
  const open: PoolConnection[] = []

  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), database: DATABASE, connectionLimit: 6 })
    await bootstrapMySqlFixture(pool)
    // A blocked lock fails the test within seconds instead of the server's default 50 s.
    store = new DrizzleMySqlWorkflowStore({
      query: pool.query.bind(pool) as Pool["query"],
      getConnection: (async () => { const connection = await pool.getConnection(); await connection.query("SET SESSION innodb_lock_wait_timeout = 2"); return connection }) as Pool["getConnection"],
    })
  })
  afterAll(async () => {
    for (const connection of open) { await connection.rollback().catch(() => undefined); connection.release() }
    await pool?.end()
    await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin?.end()
  })

  it("delivering to a parked instance does not wait for row locks on another instance's receipts", async () => {
    const instances = ["lock-a", "lock-b", "lock-c", "lock-d"]
    for (const id of instances) await store.start({ id, workflowType: "t", workflowVersion: 1, executionScope: scope, initialStep: "p0", variables: {} })
    // Many pending receipts spread over a few instances: the optimizer then prefers walking the seq order over a per-instance index probe.
    // lock-a is first in seq order, so a seq-ordered scan reaches its receipts before any of lock-b's.
    for (const id of instances) {
      await pool.query("INSERT INTO workflow_signals (id,instance_id,name,payload) SELECT CONCAT(?,'-r',n),?,'go','{}' FROM (SELECT ROW_NUMBER() OVER () AS n FROM information_schema.columns LIMIT 80) AS numbers", [id, id])
    }
    await pool.query("ANALYZE TABLE workflow_signals")
    await pool.query("UPDATE workflows SET status='waiting', waiting_signal='go' WHERE id='lock-b'")
    const holder = await pool.getConnection()
    open.push(holder)
    await holder.beginTransaction()
    await holder.query("SELECT id FROM workflow_signals WHERE instance_id='lock-a' AND id='lock-a-r1' FOR UPDATE")

    await expect(store.deliverSignal({ id: "b-new", instanceId: "lock-b", name: "go", payload: {} })).resolves.toEqual({ delivered: true, duplicate: false })
    expect(await store.get("lock-b")).toMatchObject({ status: "pending", resumeSignalId: "lock-b-r1" })
  })
})
