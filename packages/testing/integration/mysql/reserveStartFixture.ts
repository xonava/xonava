import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlDurableExecutionAuthorityMigration, applyMySqlUtcTimestampDefaultsMigration, applyMySqlJobScopeKeyMigration, applyMySqlJobClaimOrderMigration } from "../../fixtures/mysql/bootstrap.js"
import type { ReserveStartFixture } from "../shared/reserveStartFixture.js"

export const RESERVE_START_MYSQL_DATABASE = "framework_rs_jobs"
const ms = (value: unknown): number | null => (value === null || value === undefined ? null : new Date(value as string).getTime())

function databaseUrl(): string {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${RESERVE_START_MYSQL_DATABASE}`
  return url.toString()
}

/** InnoDB may pick a raw test UPDATE as a deadlock victim next to concurrent claims, so it is repeated like the store's own writes. */
async function retryDeadlock<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run() } catch (error) { if ((error as { errno?: number }).errno !== 1213 || attempt >= 5) throw error }
  }
}

/** Creates the database (once, from the test) and returns a fixture over its own pool. The crash worker calls this without `createDatabase`. */
export function openMySqlReserveStartFixture(history: "best_effort" | "required"): ReserveStartFixture & { pool: Pool; createDatabase(): Promise<void>; dropDatabase(): Promise<void> } {
  const pool: Pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 12 })
  const q = async (sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0] as Record<string, unknown>[]
  const admin = async (run: (pool: Pool) => Promise<void>) => {
    const adminPool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    try { await run(adminPool) } finally { await adminPool.end() }
  }
  return {
    pool,
    label: `mysql/${history}`,
    store: new DrizzleMySqlJobStore(pool, { executionHistory: history }),
    historyRequired: history === "required",
    expiredFinalAttemptError: "LEASE_EXPIRED_ATTEMPTS_EXHAUSTED",
    createDatabase: async () => {
      await admin(async (adminPool) => {
        await adminPool.query(`DROP DATABASE IF EXISTS \`${RESERVE_START_MYSQL_DATABASE}\``)
        await adminPool.query(`CREATE DATABASE \`${RESERVE_START_MYSQL_DATABASE}\``)
      })
      const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/mysql/migrations/0001_framework.sql"), "utf8")
      for (const statement of source.split(";").map((value) => value.trim()).filter(Boolean)) {
        if (/^CREATE TABLE (?:IF NOT EXISTS )?(jobs|job_executions)\b/.exec(statement)) await pool.query(statement)
      }
      await applyMySqlJobScopeKeyMigration(pool)
      await applyMySqlJobClaimOrderMigration(pool)
      await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
      await applyMySqlDurableExecutionAuthorityMigration(pool)
      await applyMySqlUtcTimestampDefaultsMigration(pool)
    },
    dropDatabase: async () => { await admin(async (adminPool) => { await adminPool.query(`DROP DATABASE IF EXISTS \`${RESERVE_START_MYSQL_DATABASE}\``) }) },
    reset: async () => { await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs") },
    expireLease: async (id) => { await retryDeadlock(() => pool.query("UPDATE jobs SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 HOUR WHERE id = ? AND status = 'running'", [id])) },
    row: async (id) => {
      const r = (await q("SELECT * FROM jobs WHERE id = ?", [id]))[0]!
      return { status: r.status as string, attempts: r.attempt as number, startedAt: ms(r.started_at), claimToken: r.claim_token as string | null, leaseOwner: r.worker_id as string | null, leaseExpiresAt: ms(r.lease_expires_at), lastError: r.last_error as string | null }
    },
    history: async (id) => (await q("SELECT attempt, worker_id, status FROM job_executions WHERE job_id = ? ORDER BY finished_at, id", [id])).map((r) => ({ attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
    forceLegacyClaim: async (id, workerId, token, attempts) => {
      await retryDeadlock(() => pool.query("UPDATE jobs SET status = 'running', worker_id = ?, claim_token = ?, attempt = ?, started_at = UTC_TIMESTAMP(3), next_attempt_at = NULL, lease_expires_at = UTC_TIMESTAMP(3) + INTERVAL 1 HOUR WHERE id = ?", [workerId, token, attempts, id]))
    },
    close: async () => { await pool.end() },
  }
}
