import pg from "pg"
import { governanceTablesSql } from "../shared/governanceTables.js"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleJobStore, createDrizzlePgAuditRetention, createDrizzleScheduleStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { defineRetentionRunnerScenarios } from "../shared/retentionRunner.js"

const SCHEMA = "df_retention_runner"
const s = pgSchema(SCHEMA)
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const jobs = s.table("jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"),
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
const schedules = s.table("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: boolean("enabled"), paused: boolean("paused"), overlapPolicy: text("overlap_policy"),
  misfirePolicy: text("misfire_policy"), nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: ts("quarantined_at"), quarantineReason: text("quarantine_reason"), remainingOccurrences: integer("remaining_occurrences"), authority: text("authority"),
})
const audit = s.table("audit", { id: text("id").primaryKey(), createdAt: ts("created_at").notNull(), action: text("action").notNull() })

const DDL = `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.jobs(id text primary key, job_type text, job_version int, tenant_id text, scope text, payload text, status text, priority int, attempts int NOT NULL, max_attempts int NOT NULL, run_at timestamptz, next_attempt_at timestamptz, lease_owner text, lease_expires_at timestamptz, claim_token text, idempotency_key text, idempotency_scope text, fingerprint text, correlation_id text, last_error text, result_payload text, metadata text, created_at timestamptz, started_at timestamptz, completed_at timestamptz, partition_key text, UNIQUE(idempotency_scope, idempotency_key), authority text);
CREATE TABLE ${SCHEMA}.job_executions(id text primary key, job_id text not null, attempt int not null, worker_id text not null, status text not null, error_message text, started_at timestamptz not null, finished_at timestamptz not null);
CREATE TABLE ${SCHEMA}.schedules(id text primary key, job_type text, job_version int, tenant_id text, scope text, payload text, cron_expression text, timezone text, enabled boolean, paused boolean NOT NULL DEFAULT false, overlap_policy text, misfire_policy text, next_run_at timestamptz, last_run_at timestamptz, last_status text, last_error text, lease_owner text, lease_expires_at timestamptz, claim_token text, failure_count int NOT NULL DEFAULT 0, quarantined_at timestamptz, quarantine_reason text, remaining_occurrences int, authority text);
CREATE TABLE ${SCHEMA}.audit(id text PRIMARY KEY, created_at timestamptz NOT NULL, action text NOT NULL);`

describe("PostgreSQL retention runner", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  beforeAll(async () => { await pool.query(DDL); await pool.query((await governanceTablesSql("postgres")).replaceAll("framework_test.", `${SCHEMA}.`)) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineRetentionRunnerScenarios({
    label: "postgres",
    jobStore: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) as DrizzleJobStore,
    scheduleStore: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }),
    audit: createDrizzlePgAuditRetention(drizzle(pool) as never, audit),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.schedules, ${SCHEMA}.audit`) },
    ageJob: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET completed_at = now() - interval '3 days' WHERE id = $1 AND completed_at IS NOT NULL`, [id]) },
    insertAudit: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.audit (id, created_at, action) VALUES ($1, now() - ($2 * interval '1 millisecond'), 'update')`, [id, ageMs]) },
    auditIds: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.audit ORDER BY id`)).rows.map((row: { id: string }) => row.id),
    insertSchedule: async (row) => { await pool.query(`INSERT INTO ${SCHEMA}.schedules(id,job_type,job_version,tenant_id,scope,payload,cron_expression,timezone,enabled,overlap_policy,misfire_policy,next_run_at,authority) VALUES($1,$2,1,NULL,'system',$3,'0 * * * *','UTC',true,'allow','fire_now',now() - interval '1 minute',$4)`, [row.id, row.jobType, JSON.stringify(row.payload), row.authority]) },
    readSchedule: async (id) => ({ lastStatus: (await pool.query(`SELECT last_status FROM ${SCHEMA}.schedules WHERE id=$1`, [id])).rows[0]!.last_status as string | null }),
  })
})
