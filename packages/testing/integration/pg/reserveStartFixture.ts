import pg from "pg"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleJobStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import type { ReserveStartFixture } from "../shared/reserveStartFixture.js"

export const RESERVE_START_PG_SCHEMA = "rs_jobs"
const s = pgSchema(RESERVE_START_PG_SCHEMA)
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const jobs = s.table("jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"),
  payload: text("payload"), status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"),
  runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"), leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"),
  idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"),
  lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"),
  completedAt: ts("completed_at"), partitionKey: text("partition_key"), authority: text("authority"),
})
const execs = s.table("job_executions", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"),
  errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at"),
})

const SCHEMA = RESERVE_START_PG_SCHEMA
export const RESERVE_START_PG_DDL = `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.jobs(id text primary key, job_type text, job_version int, tenant_id text, scope text, scope_key text, payload text, status text, priority int, attempts int NOT NULL, max_attempts int NOT NULL, run_at timestamptz, next_attempt_at timestamptz, lease_owner text, lease_expires_at timestamptz, claim_token text, idempotency_key text, idempotency_scope text, fingerprint text, correlation_id text, last_error text, result_payload text, metadata text, created_at timestamptz, started_at timestamptz, completed_at timestamptz, partition_key text, authority text, UNIQUE(idempotency_scope, idempotency_key));
CREATE TABLE ${SCHEMA}.job_executions(id text primary key, job_id text not null, attempt int not null, worker_id text not null, status text not null, error_message text, started_at timestamptz not null, finished_at timestamptz not null);`

const ms = (value: unknown): number | null => (value === null || value === undefined ? null : new Date(value as string).getTime())

/** Creates the schema (once, from the test) and returns a fixture over its own pool. The crash worker calls this without the DDL. */
export function openPgReserveStartFixture(history: "best_effort" | "required"): ReserveStartFixture & { pool: pg.Pool; createSchema(): Promise<void>; dropSchema(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Record<string, unknown>[]
  return {
    pool,
    label: `postgres/${history}`,
    store: createDrizzleJobStore(createPgSession(drizzle(pool) as never), { jobsTable: jobs, executionsTable: execs, executionHistory: history, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }),
    historyRequired: history === "required",
    expiredFinalAttemptError: "Lease expired on final attempt",
    createSchema: async () => { await pool.query(RESERVE_START_PG_DDL) },
    dropSchema: async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`) },
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions`) },
    expireLease: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET lease_expires_at = now() - interval '1 hour' WHERE id = $1 AND status = 'running'`, [id]) },
    row: async (id) => {
      const r = (await q(`SELECT * FROM ${SCHEMA}.jobs WHERE id = $1`, [id]))[0]!
      return { status: r.status as string, attempts: r.attempts as number, startedAt: ms(r.started_at), claimToken: r.claim_token as string | null, leaseOwner: r.lease_owner as string | null, leaseExpiresAt: ms(r.lease_expires_at), lastError: r.last_error as string | null }
    },
    history: async (id) => (await q(`SELECT attempt, worker_id, status FROM ${SCHEMA}.job_executions WHERE job_id = $1 ORDER BY finished_at, id`, [id])).map((r) => ({ attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
    forceLegacyClaim: async (id, workerId, token, attempts) => {
      await pool.query(`UPDATE ${SCHEMA}.jobs SET status = 'running', lease_owner = $2, claim_token = $3, attempts = $4, started_at = now(), next_attempt_at = NULL, lease_expires_at = now() + interval '1 hour' WHERE id = $1`, [id, workerId, token, attempts])
    },
    close: async () => { await pool.end() },
  }
}
