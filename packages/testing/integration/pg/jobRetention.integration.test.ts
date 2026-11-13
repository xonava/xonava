import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { DrizzlePgJobProgressStore, createDrizzleJobStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { defineJobRetentionScenarios } from "../shared/jobRetention.js"

const SCHEMA = "df_job_retention"
const s = pgSchema(SCHEMA)
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const jobs = s.table("jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"),
  payload: text("payload"), status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"),
  runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"), leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"),
  idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"),
  lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"),
  completedAt: ts("completed_at"), partitionKey: text("partition_key"),
})
const execs = s.table("job_executions", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"),
  errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at"),
})

const DDL = `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.jobs(id text primary key, job_type text, job_version int, tenant_id text, scope text, scope_key text, payload text, status text, priority int, attempts int NOT NULL, max_attempts int NOT NULL, run_at timestamptz, next_attempt_at timestamptz, lease_owner text, lease_expires_at timestamptz, claim_token text, idempotency_key text, idempotency_scope text, fingerprint text, correlation_id text, last_error text, result_payload text, metadata text, created_at timestamptz, started_at timestamptz, completed_at timestamptz, partition_key text, UNIQUE(idempotency_scope, idempotency_key));
CREATE TABLE ${SCHEMA}.job_executions(id text primary key, job_id text not null, attempt int not null, worker_id text not null, status text not null, error_message text, started_at timestamptz not null, finished_at timestamptz not null);
CREATE TABLE ${SCHEMA}.job_progress(job_id text primary key, attempt int not null, sequence bigint not null, percent double precision, checkpoint jsonb, updated_at timestamptz not null);`


describe("PostgreSQL job retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const columns = getTableColumns(jobs)
  beforeAll(async () => { await pool.query(DDL) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineJobRetentionScenarios({
    label: "postgres",
    store: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: columns as never, executions: getTableColumns(execs) as never } }) as DrizzleJobStore,
    progress: new DrizzlePgJobProgressStore(pool, { schema: SCHEMA, jobsTable: "jobs", jobColumns: columns as never }),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.job_progress`) },
    age: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET completed_at = now() - interval '3 days' WHERE id = $1 AND completed_at IS NOT NULL`, [id]) },
    executionCount: async (id) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.job_executions WHERE job_id = $1`, [id])).rows[0].n),
    progressJobs: async () => (await pool.query(`SELECT job_id FROM ${SCHEMA}.job_progress ORDER BY job_id`)).rows.map((row: { job_id: string }) => row.job_id),
  })
})
