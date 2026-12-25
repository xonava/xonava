import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleJobStore, createDrizzleScheduleStore, createPgSession, DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { createJobRegistry, dispatchDueJobs, type JobExecutionContext } from "@xonava/core/execution"
import { pgCertificationUrl } from "./database.js"
import { readPostgresMigration } from "../../fixtures/postgres/bootstrap.js"
import { POSTGRES_FIXTURE_MIGRATIONS } from "../../fixtures/postgres/schema.js"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { assertOperationEnqueuesWithItsOwnAuthority } from "../shared/executionAuthorityOperation.js"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { authorityFor } from "../shared/executionAuthority.js"
import { runAuthorityScenarios, tenantRequester, type AuthorityBackend } from "../shared/executionAuthorityScenarios.js"

// Own schema: other suites share this server. The deployment-owned tables (jobs, schedules) are created in their pre-0009 shape,
// with rows from "before the migration", and 0009 is applied on top.
const SCHEMA = "authority_it_pg"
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
  leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: ts("quarantined_at"), quarantineReason: text("quarantine_reason"), authority: text("authority"),
})
const PRE_0009 = `
CREATE TABLE ${SCHEMA}.jobs(id text primary key, job_type text, job_version int, tenant_id text, scope text, payload text, status text, priority int, attempts int, max_attempts int, run_at timestamptz, next_attempt_at timestamptz, lease_owner text, lease_expires_at timestamptz, claim_token text, idempotency_key text, idempotency_scope text, fingerprint text, correlation_id text, last_error text, result_payload text, metadata text, created_at timestamptz, started_at timestamptz, completed_at timestamptz, partition_key text, UNIQUE(idempotency_scope, idempotency_key));
CREATE TABLE ${SCHEMA}.job_executions(id text primary key, job_id text not null, attempt int not null, worker_id text not null, status text not null, error_message text, started_at timestamptz not null, finished_at timestamptz not null);
CREATE TABLE ${SCHEMA}.schedules(id text primary key, job_type text, job_version int, tenant_id text, scope text, payload text, cron_expression text, timezone text, enabled boolean, paused boolean, overlap_policy text, misfire_policy text, next_run_at timestamptz, last_run_at timestamptz, last_status text, last_error text, lease_owner text, lease_expires_at timestamptz, claim_token text, failure_count int NOT NULL DEFAULT 0, quarantined_at timestamptz, quarantine_reason text);`
const LEGACY_TENANT = "pre-0009-tenant"

describe("PostgreSQL durable execution authority (migration 0009)", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows
  const session = createPgSession(drizzle(pool) as never)
  const jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  const scheduleStore = createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })
  const workflowStore = new DrizzlePgWorkflowStore(pool as never, { schema: SCHEMA })
  const migration = () => readPostgresMigration("0009_durable_execution_authority.sql", SCHEMA)

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    for (const name of POSTGRES_FIXTURE_MIGRATIONS.filter((file) => file !== "0009_durable_execution_authority.sql" && file !== "0010_remaining_framework_tables.sql" && file !== "0013_indexes_and_retention.sql" && file !== "0014_dispatch_indexes.sql" && file !== "0015_audit_chain.sql" && file !== "0016_tenant_fairness.sql" && file !== "0017_audit_reason.sql" && file !== "0019_machine_identity.sql" && file !== "0023_audit_coverage.sql" && file !== "0024_notifications.sql")) await pool.query(await readPostgresMigration(name, SCHEMA))
    await pool.query(PRE_0009)
    await pool.query(`INSERT INTO ${SCHEMA}.jobs(id, job_type, job_version, tenant_id, scope, payload, status, priority, attempts, max_attempts, run_at, next_attempt_at, idempotency_key, idempotency_scope, fingerprint, created_at) VALUES ('pre-job', 'pre.job', 1, $1, 'tenant', '{}', 'pending', 0, 0, 3, now() - interval '1 minute', now() - interval '1 minute', 'pre-k', 'tenant:${LEGACY_TENANT}', 'fp', now())`, [LEGACY_TENANT])
    await pool.query(`INSERT INTO ${SCHEMA}.schedules(id, job_type, job_version, tenant_id, scope, payload, cron_expression, timezone, enabled, paused, overlap_policy, misfire_policy, next_run_at) VALUES ('pre-schedule', 'pre.scheduled', 1, $1, 'tenant', '{}', '*/5 * * * *', 'UTC', true, false, 'allow', 'fire_now', now() - interval '1 minute')`, [LEGACY_TENANT])
    await pool.query(`INSERT INTO ${SCHEMA}.workflows(id, workflow_type, workflow_version, execution_scope, status, current_step, variables) VALUES ('pre-workflow', 'pre.flow', 1, $1, 'pending', 'a', '{}')`, [JSON.stringify({ kind: "tenant", tenantId: LEGACY_TENANT })])
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  it("adds a nullable text authority column to jobs, schedules and workflows, keeps existing rows NULL, and is safe to re-run", async () => {
    const before = await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'authority'`, [SCHEMA])
    expect(before).toEqual([])
    await pool.query(await migration())
    await pool.query(await migration())
    const columns = await q(`SELECT table_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'authority' ORDER BY table_name`, [SCHEMA])
    expect(columns).toEqual([
      { table_name: "jobs", data_type: "text", is_nullable: "YES" },
      { table_name: "schedules", data_type: "text", is_nullable: "YES" },
      { table_name: "workflows", data_type: "text", is_nullable: "YES" },
    ])
    expect(await q(`SELECT authority FROM ${SCHEMA}.jobs WHERE id = 'pre-job'`)).toEqual([{ authority: null }])
    expect(await q(`SELECT authority FROM ${SCHEMA}.schedules WHERE id = 'pre-schedule'`)).toEqual([{ authority: null }])
    expect(await q(`SELECT authority FROM ${SCHEMA}.workflows WHERE id = 'pre-workflow'`)).toEqual([{ authority: null }])
    expect(await q(`SELECT migration_id FROM ${SCHEMA}.xonava_schema_version WHERE migration_id = '0009_durable_execution_authority'`)).toHaveLength(1)
  })

  it("leaves a pre-existing job untouched, ignores the removed legacy option, and runs it only once its authority is backfilled", async () => {
    const requester = tenantRequester(LEGACY_TENANT)
    const stored = await jobStore.getById({ id: "pre-job", requester })
    expect(stored).toMatchObject({ id: "pre-job" })
    expect(stored!.authority ?? null).toBeNull()
    const seen: JobExecutionContext[] = []
    const registry = createJobRegistry()
    registry.register({ type: "pre.job", version: 1, scope: "tenant", maxAttempts: 3, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async (execution) => { seen.push(execution); return { success: true } } })
    const run = (extra: Record<string, unknown>) => dispatchDueJobs({ store: jobStore, registry, workerId: "pre-runner", leaseDurationMs: 30_000, claimLimit: 5, requester, ...extra } as never)
    expect(await run({})).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.getById({ id: "pre-job", requester })).toMatchObject({ status: "pending", currentAttempt: 0, lastError: null })
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // The removed legacyAuthority option has no effect: the row is still not claimed, run or consumed.
    expect(await run({ legacyAuthority: { mode: "system-identity", identityId: "migration-bot" } })).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // Backfilling the column from a trusted source is the migration path: the job then runs as that stored authority.
    await q(`UPDATE ${SCHEMA}.jobs SET authority = $2 WHERE id = $1`, ["pre-job", encodeDurableExecutionAuthority(authorityFor({ kind: "tenant", tenantId: LEGACY_TENANT }))])
    expect(await run({})).toMatchObject({ succeeded: 1 })
    expect(seen[0]!.authority).toMatchObject({ source: "stored", identity: { actor: { id: "integration-actor" } }, scope: { kind: "tenant", tenantId: LEGACY_TENANT } })
  })

  it("leaves a pre-existing workflow instance untouched until its authority is backfilled", async () => {
    const instance = await workflowStore.get("pre-workflow")
    expect(instance!.authority ?? null).toBeNull()
  })

  it("persists, reads back and runs authority for jobs, workflows and schedules", async () => {
    const backend: AuthorityBackend = {
      jobStore, workflowStore, scheduleStore,
      insertSchedule: async (row) => { await q(`INSERT INTO ${SCHEMA}.schedules(id, job_type, job_version, tenant_id, scope, payload, cron_expression, timezone, enabled, paused, overlap_policy, misfire_policy, next_run_at, authority) VALUES ($1, $2, $3, $4, 'tenant', '{}', '*/5 * * * *', 'UTC', true, false, 'allow', 'fire_now', now() - interval '1 minute', $5)`, [row.id, row.jobType, row.jobVersion, row.tenantId, row.authority]) },
      rawAuthority: async (table, id) => ((await q(`SELECT authority FROM ${SCHEMA}.${table} WHERE id = $1`, [id]))[0] as { authority: string | null } | undefined)?.authority ?? null,
      setRawAuthority: async (table, id, value) => { await q(`UPDATE ${SCHEMA}.${table} SET authority = $2 WHERE id = $1`, [id, value]) },
    }
    await runAuthorityScenarios(backend, "pg-auth")
  })

  it("an operation run through the pipeline enqueues a job and a workflow that run with exactly its identity and scope", async () => {
    const persistence = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: { get: () => undefined } as never })
    await assertOperationEnqueuesWithItsOwnAuthority({ persistence, jobStore, workflowStore, scheduleStore, shape: "standard" }, "pg-op")
  })

  it("refuses to store authority through a column map without the authority column", async () => {
    const { authority: _unused, ...withoutColumn } = getTableColumns(jobs)
    const store = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: withoutColumn as never, executions: getTableColumns(execs) as never } })
    const { authorityFor, } = await import("../shared/executionAuthority.js")
    const scope = { kind: "tenant", tenantId: "pg-auth-nocol" } as const
    await expect(store.enqueue({ requester: tenantRequester("pg-auth-nocol"), job: { executionScope: scope, jobType: "x", jobVersion: 1, payload: {} }, authority: authorityFor(scope) })).rejects.toThrow(/authority/)
    expect(await q(`SELECT id FROM ${SCHEMA}.jobs WHERE tenant_id = 'pg-auth-nocol'`)).toEqual([])
  })
})
