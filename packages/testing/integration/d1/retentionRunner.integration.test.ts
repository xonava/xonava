import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleD1AuditRetention, createDrizzleJobStore, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { defineRetentionRunnerScenarios } from "../shared/retentionRunner.js"

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("rr_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"),
  idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"),
  resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"), authority: text("authority"),
})
const execs = sqliteTable("rr_execs", { id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
const schedules = sqliteTable("rr_schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: integer("enabled", { mode: "boolean" }), overlapPolicy: text("overlap_policy"),
  misfirePolicy: text("misfire_policy"), nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: integer("quarantined_at", { mode: "timestamp_ms" }), quarantineReason: text("quarantine_reason"), remainingOccurrences: integer("remaining_occurrences"), authority: text("authority"),
})
const audit = sqliteTable("rr_audit", { id: text("id").primaryKey(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull() })
const SCHEMA = [
  "CREATE TABLE rr_jobs (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, payload TEXT, status TEXT, priority INTEGER, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, run_at INTEGER, next_attempt_at INTEGER, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, idempotency_key TEXT, idempotency_scope TEXT, fingerprint TEXT, correlation_id TEXT, last_error TEXT, result_payload TEXT, metadata TEXT, created_at INTEGER, started_at INTEGER, completed_at INTEGER, partition_key TEXT, authority TEXT)",
  "CREATE UNIQUE INDEX rr_jobs_idem ON rr_jobs (idempotency_scope, idempotency_key)",
  "CREATE TABLE rr_execs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER, worker_id TEXT, status TEXT, error_message TEXT, started_at INTEGER, finished_at INTEGER)",
  "CREATE TABLE rr_schedules (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, payload TEXT, cron_expression TEXT, timezone TEXT, enabled INTEGER, overlap_policy TEXT, misfire_policy TEXT, next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, failure_count INTEGER NOT NULL DEFAULT 0, quarantined_at INTEGER, quarantine_reason TEXT, remaining_occurrences INTEGER, authority TEXT)",
  "CREATE TABLE rr_audit (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
]

describe("D1 retention runner", () => {
  let fixture: D1Fixture
  let stores: { jobStore: ReturnType<typeof createDrizzleJobStore>; scheduleStore: ReturnType<typeof createDrizzleScheduleStore>; audit: ReturnType<typeof createDrizzleD1AuditRetention> }
  beforeAll(async () => {
    fixture = await openD1Fixture()
    for (const statement of SCHEMA) await fixture.db.exec(statement)
    const session = createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository
    stores = {
      jobStore: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }),
      scheduleStore: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }),
      audit: createDrizzleD1AuditRetention(drizzle(fixture.db as never) as never, audit),
    }
  })
  afterAll(async () => { await fixture?.close() })
  const lazy = <T extends object>(make: () => T): T => new Proxy({} as T, { get: (_target, key) => (make() as Record<PropertyKey, unknown>)[key] })
  const db = () => fixture.db
  defineRetentionRunnerScenarios({
    label: "d1",
    jobStore: lazy(() => stores.jobStore) as never,
    scheduleStore: lazy(() => stores.scheduleStore),
    audit: lazy(() => stores.audit),
    reset: async () => { for (const table of ["rr_jobs", "rr_execs", "rr_schedules", "rr_audit"]) await db().prepare(`DELETE FROM ${table}`).run() },
    ageJob: async (id) => { await db().prepare(`UPDATE rr_jobs SET completed_at = ${NOW_MS} - 3 * 86400000 WHERE id = ? AND completed_at IS NOT NULL`).bind(id).run() },
    insertAudit: async (id, ageMs) => { await db().prepare(`INSERT INTO rr_audit (id, created_at) VALUES (?, ${NOW_MS} - ?)`).bind(id, ageMs).run() },
    auditIds: async () => (((await db().prepare("SELECT id FROM rr_audit ORDER BY id").all()).results ?? []) as { id: string }[]).map((row) => row.id),
    insertSchedule: async (row) => { await db().prepare(`INSERT INTO rr_schedules(id,job_type,job_version,tenant_id,scope,payload,cron_expression,timezone,enabled,overlap_policy,misfire_policy,next_run_at,authority) VALUES(?,?,1,NULL,'system',?,'0 * * * *','UTC',1,'allow','fire_now',${NOW_MS} - 60000,?)`).bind(row.id, row.jobType, JSON.stringify(row.payload), row.authority).run() },
    readSchedule: async (id) => ({ lastStatus: (await db().prepare("SELECT last_status FROM rr_schedules WHERE id=?").bind(id).first<{ last_status: string | null }>())!.last_status }),
  })
})
