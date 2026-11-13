import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { JobRetentionPort, JobStore } from "@xonava/core/execution"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { defineJobRetentionScenarios } from "../shared/jobRetention.js"

const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("df_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"),
  idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"),
  resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"),
})
const execs = sqliteTable("df_execs", { id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
const SCHEMA = [
  "CREATE TABLE df_jobs (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, scope_key TEXT, payload TEXT, status TEXT, priority INTEGER, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, run_at INTEGER, next_attempt_at INTEGER, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, idempotency_key TEXT, idempotency_scope TEXT, fingerprint TEXT, correlation_id TEXT, last_error TEXT, result_payload TEXT, metadata TEXT, created_at INTEGER, started_at INTEGER, completed_at INTEGER, partition_key TEXT)",
  "CREATE UNIQUE INDEX df_jobs_idem ON df_jobs (idempotency_scope, idempotency_key)",
  "CREATE TABLE df_execs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER, worker_id TEXT, status TEXT, error_message TEXT, started_at INTEGER, finished_at INTEGER)",
]

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

// D1's progress store fences writes with a lease table that has no job status, so it has no retention and is not driven here.
describe("D1 job retention", () => {
  let fixture: D1Fixture
  let store: JobStore & JobRetentionPort
  beforeAll(async () => {
    fixture = await openD1Fixture()
    for (const statement of SCHEMA) await fixture.db.exec(statement)
    store = createDrizzleJobStore(createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  defineJobRetentionScenarios({
    label: "d1",
    store: new Proxy({} as JobStore & JobRetentionPort, { get: (_target, property) => (...args: unknown[]) => ((store as never)[property as never] as (...a: unknown[]) => unknown).apply(store, args) }),
    reset: async () => { await run("DELETE FROM df_execs"); await run("DELETE FROM df_jobs") },
    age: async (id) => { await run(`UPDATE df_jobs SET completed_at = ${NOW_MS} - 259200000 WHERE id = ? AND completed_at IS NOT NULL`, id) },
    executionCount: async (id) => Number(((await fixture.db.prepare("SELECT COUNT(*) AS n FROM df_execs WHERE job_id = ?").bind(id).first()) as { n: number }).n),
  })
})
