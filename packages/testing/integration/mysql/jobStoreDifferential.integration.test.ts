import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { applyMySqlByteExactIdentifiersMigration } from "../../fixtures/mysql/bootstrap.js"
import { applyMySqlJobScopeKeyMigration, applyMySqlJobClaimOrderMigration } from "../../fixtures/mysql/bootstrap.js"
import { defineConcurrentLinearizability, defineConcurrentStorm, defineDispatcherAgainstStore } from "../shared/jobStoreDifferentialConcurrency.js"
import { defineLifecycleDifferential, defineLifecycleRegressions, printCoverage, type JobStoreDifferentialDriver, type RawJobRow } from "../shared/jobStoreDifferential.js"
import { defineJobFencing } from "../shared/fencingContracts.js"
import { defineJobFairness } from "../shared/jobFairness.js"

/** The storm runs this UPDATE concurrently with claims; InnoDB may pick it as a deadlock victim, so it is repeated like the store's writes. */
async function retryDeadlock<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run() } catch (error) { if ((error as { errno?: number }).errno !== 1213 || attempt >= 5) throw error }
  }
}

const DATABASE = uniqueMySqlDatabase("jobs")
const SYSTEM = { scope: "system", actorId: "it" } as const
const ms = (value: unknown): number | null => (value === null || value === undefined ? null : new Date(value as string).getTime())

function databaseUrl(): string {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  return url.toString()
}

describe("MySQL job store differential", () => {
  // The pool connects lazily; the database is created in beforeAll before the first query.
  const pool: Pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 12 })
  const q = async (sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0] as Record<string, unknown>[]
  const driverFor = (history: "best_effort" | "required"): JobStoreDifferentialDriver => ({
    label: `mysql/${history}`,
    store: new DrizzleMySqlJobStore(pool, { executionHistory: history }),
    historyRequired: false,
    zombieFirst: true,
    expiredFinalAttemptError: "LEASE_EXPIRED_ATTEMPTS_EXHAUSTED",
    reset: async () => { await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs") },
    expireLease: async (id) => { await retryDeadlock(() => pool.query("UPDATE jobs SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 HOUR WHERE id = ? AND status = 'running'", [id])) },
    clearScopeKey: async (id) => { await pool.query("UPDATE jobs SET scope_key = NULL WHERE id = ?", [id]) },
    dump: async (): Promise<RawJobRow[]> => (await q("SELECT * FROM jobs")).map((r) => ({
      id: r.id as string, status: r.status as string, attempts: r.attempt as number, maxAttempts: r.max_attempts as number, priority: r.priority as number,
      runAt: ms(r.run_at)!, nextAttemptAt: ms(r.next_attempt_at), leaseOwner: r.worker_id as string | null, claimToken: r.claim_token as string | null,
      leaseExpiresAt: ms(r.lease_expires_at), lastError: r.last_error as string | null, resultPayload: r.result_payload, startedAt: ms(r.started_at),
      completedAt: ms(r.completed_at), partitionKey: r.partition_key as string | null, correlationId: r.correlation_id as string | null,
      idempotencyKey: r.idempotency_key as string | null, tenantId: r.tenant_id as string | null, scope: r.scope as string, scopeKey: (r.scope_key ?? null) as string | null, jobType: r.job_type as string,
      jobVersion: r.job_version as number, payload: r.payload, metadata: r.metadata,
    })),
    executionsFor: async (jobIds) => (await q("SELECT id, job_id, attempt, worker_id, status FROM job_executions WHERE job_id IN (?)", [jobIds])).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
    executions: async (ids) => (await q("SELECT id, job_id, attempt, worker_id, status FROM job_executions WHERE id IN (?)", [ids])).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
  })

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/mysql/migrations/0001_framework.sql"), "utf8")
    for (const statement of source.split(";").map((value) => value.trim()).filter(Boolean)) {
      const match = /^CREATE TABLE (?:IF NOT EXISTS )?(jobs|job_executions)\b/.exec(statement)
      if (match) await pool.query(statement)
    }
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlJobClaimOrderMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
    // The dispatcher only claims jobs that carry execution authority, so the table needs the 0010 column (jobs only: no schedules or workflows here).
    await pool.query("ALTER TABLE jobs ADD COLUMN authority MEDIUMTEXT NULL")
  })
  afterAll(async () => {
    printCoverage("mysql")
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })

  it("two claims that overlap after the dead-letter sweep do not deadlock (mysql)", async () => {
    await driverFor("best_effort").reset()
    const plain = new DrizzleMySqlJobStore(pool)
    for (let index = 0; index < 4; index++) await plain.enqueue({ requester: SYSTEM, job: { jobType: "sweep", jobVersion: 1, payload: {}, executionScope: { kind: "system", systemKey: "framework" } } })
    // Both claims are held after their sweep until both have run it, which is when a locking sweep made them hold the same index gap.
    let arrived = 0, rollbacks = 0
    let open!: () => void
    const both = new Promise<void>((resolve) => { open = resolve })
    const store = new DrizzleMySqlJobStore({
      query: pool.query.bind(pool),
      getConnection: async () => {
        const connection = await pool.getConnection()
        let held = false
        return new Proxy(connection, {
          get: (target, key) => {
            if (key === "rollback") return async () => { rollbacks++; await target.rollback() }
            if (key === "query") return async (sql: string, params: unknown[]) => {
              const result = await target.query(sql, params)
              if (!held && sql.includes("attempt>=max_attempts")) { held = true; if (++arrived === 2) open(); await both }
              return result
            }
            const value = Reflect.get(target, key) as unknown
            return typeof value === "function" ? value.bind(target) : value
          },
        })
      },
    })
    const claims = await Promise.all(["w1", "w2"].map((workerId) => store.claimDue({ limit: 2, workerId, leaseDurationMs: 60_000, requester: SYSTEM })))
    expect(rollbacks).toBe(0)
    expect(new Set(claims.flat().map((job) => job.id)).size).toBe(4)
  })

  defineJobFencing("mysql", driverFor("best_effort"))
  defineJobFairness("mysql", driverFor("best_effort"))
  defineLifecycleRegressions(driverFor("required"))
  defineLifecycleDifferential(driverFor("required"))
  defineLifecycleDifferential(driverFor("best_effort"))
  defineConcurrentLinearizability(driverFor("required"))
  defineConcurrentLinearizability(driverFor("best_effort"))
  defineConcurrentStorm(driverFor("required"))
  defineDispatcherAgainstStore(driverFor("required"))
})
