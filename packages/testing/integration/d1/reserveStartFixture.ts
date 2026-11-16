import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import type { ReserveStartFixture } from "../shared/reserveStartFixture.js"

const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("rs_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"),
  idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"),
  resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"), authority: text("authority"),
})
const execs = sqliteTable("rs_execs", { id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
export const RESERVE_START_D1_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS rs_jobs (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, scope_key TEXT, payload TEXT, status TEXT, priority INTEGER, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, run_at INTEGER, next_attempt_at INTEGER, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, idempotency_key TEXT, idempotency_scope TEXT, fingerprint TEXT, correlation_id TEXT, last_error TEXT, result_payload TEXT, metadata TEXT, created_at INTEGER, started_at INTEGER, completed_at INTEGER, partition_key TEXT, authority TEXT)",
  "CREATE UNIQUE INDEX IF NOT EXISTS rs_jobs_idem ON rs_jobs (idempotency_scope, idempotency_key)",
  "CREATE TABLE IF NOT EXISTS rs_execs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER, worker_id TEXT, status TEXT, error_message TEXT, started_at INTEGER, finished_at INTEGER)",
]
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

/** The reserve/start job store over a D1 binding (also used by the crash worker, which opens its own binding). */
export function createD1ReserveStartStore(db: D1Fixture["db"], history: "best_effort" | "required") {
  return createDrizzleJobStore(createDrizzleD1Adapter(drizzle(db as never) as never).repository, { jobsTable: jobs, executionsTable: execs, executionHistory: history, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
}

/** Opens (or reopens, with a persist path) the Miniflare database, creates the job tables if needed and returns a fixture. */
export async function openD1ReserveStartFixture(history: "best_effort" | "required", persistPath?: string): Promise<ReserveStartFixture & { d1: D1Fixture }> {
  const d1 = await openD1Fixture(persistPath)
  for (const statement of RESERVE_START_D1_SCHEMA) await d1.db.exec(statement)
  const all = async (sql: string, ...params: unknown[]) => ((await d1.db.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  const run = async (sql: string, ...params: unknown[]) => { await d1.db.prepare(sql).bind(...params).run() }
  return {
    d1,
    label: `d1/${history}`,
    store: createD1ReserveStartStore(d1.db, history),
    historyRequired: history === "required",
    expiredFinalAttemptError: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT",
    reset: async () => { await run("DELETE FROM rs_execs"); await run("DELETE FROM rs_jobs") },
    expireLease: async (id) => { await run(`UPDATE rs_jobs SET lease_expires_at = ${NOW_MS} - 3600000 WHERE id = ? AND status = 'running'`, id) },
    row: async (id) => {
      const r = (await all("SELECT * FROM rs_jobs WHERE id = ?", id))[0]!
      return { status: r.status as string, attempts: Number(r.attempts), startedAt: num(r.started_at), claimToken: r.claim_token as string | null, leaseOwner: r.lease_owner as string | null, leaseExpiresAt: num(r.lease_expires_at), lastError: r.last_error as string | null }
    },
    history: async (id) => (await all("SELECT attempt, worker_id, status FROM rs_execs WHERE job_id = ? ORDER BY finished_at, id", id)).map((r) => ({ attempt: Number(r.attempt), workerId: r.worker_id as string, status: r.status as string })),
    forceLegacyClaim: async (id, workerId, token, attempts) => {
      await run(`UPDATE rs_jobs SET status = 'running', lease_owner = ?, claim_token = ?, attempts = ?, started_at = ${NOW_MS}, next_attempt_at = NULL, lease_expires_at = ${NOW_MS} + 3600000 WHERE id = ?`, workerId, token, attempts, id)
    },
    close: () => d1.close(),
  }
}
