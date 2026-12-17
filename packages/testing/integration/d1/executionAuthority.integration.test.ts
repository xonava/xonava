import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleScheduleStore, DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { createJobRegistry, dispatchDueJobs, type JobExecutionContext } from "@xonava/core/execution"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { applyD1Migration } from "../../fixtures/d1/bootstrap.js"
import { assertOperationEnqueuesWithItsOwnAuthority } from "../shared/executionAuthorityOperation.js"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { authorityFor } from "../shared/executionAuthority.js"
import { runAuthorityScenarios, tenantRequester, type AuthorityBackend } from "../shared/executionAuthorityScenarios.js"

// Own Miniflare instance. The fixture bootstrap already ran 0009, but the deployment-owned `jobs` and `schedules` tables do not exist
// there (the statements were skipped). This suite creates them in their pre-0009 shape, rewinds `framework_workflows` to its pre-0009
// shape, seeds rows from before the migration, and applies 0009 on top.
const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"),
  idempotencyScope: text("idempotency_scope"), fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"),
  resultPayload: text("result_payload"), metadata: text("metadata"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"),
  authority: text("authority"),
})
const execs = sqliteTable("job_executions", { id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: integer("enabled", { mode: "boolean" }), paused: integer("paused", { mode: "boolean" }),
  overlapPolicy: text("overlap_policy"), misfirePolicy: text("misfire_policy"), nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"),
  lastError: text("last_error"), leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: integer("quarantined_at", { mode: "timestamp_ms" }), quarantineReason: text("quarantine_reason"),
  authority: text("authority"),
})
const PRE_0009 = [
  "DROP TABLE IF EXISTS jobs",
  "DROP TABLE IF EXISTS job_executions",
  "DROP TABLE IF EXISTS schedules",
  "CREATE TABLE jobs (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, scope_key TEXT, payload TEXT, status TEXT, priority INTEGER, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, run_at INTEGER, next_attempt_at INTEGER, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, idempotency_key TEXT, idempotency_scope TEXT, fingerprint TEXT, correlation_id TEXT, last_error TEXT, result_payload TEXT, metadata TEXT, created_at INTEGER, started_at INTEGER, completed_at INTEGER, partition_key TEXT)",
  "CREATE UNIQUE INDEX jobs_idem ON jobs (idempotency_scope, idempotency_key)",
  "CREATE TABLE job_executions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER, worker_id TEXT, status TEXT, error_message TEXT, started_at INTEGER, finished_at INTEGER)",
  "CREATE TABLE schedules (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, job_version INTEGER NOT NULL, tenant_id TEXT, scope TEXT NOT NULL, scope_key TEXT, payload TEXT NOT NULL, cron_expression TEXT NOT NULL, timezone TEXT NOT NULL, enabled INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, overlap_policy TEXT NOT NULL, misfire_policy TEXT NOT NULL, next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, failure_count INTEGER NOT NULL DEFAULT 0, quarantined_at INTEGER, quarantine_reason TEXT)",
]
const LEGACY_TENANT = "pre-0009-tenant"

describe("D1 durable execution authority (migration 0009)", () => {
  let fixture: D1Fixture
  const all = async (sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  let jobStore: ReturnType<typeof createDrizzleJobStore>
  let scheduleStore: ReturnType<typeof createDrizzleScheduleStore>
  let workflowStore: DrizzleD1WorkflowStore

  beforeAll(async () => {
    fixture = await openD1Fixture()
    const d1 = fixture.db
    await d1.exec("ALTER TABLE framework_workflows DROP COLUMN authority")
    for (const statement of PRE_0009) await d1.exec(statement)
    const past = Date.now() - 60_000
    await run("INSERT INTO jobs (id, job_type, job_version, tenant_id, scope, payload, status, priority, attempts, max_attempts, run_at, next_attempt_at, idempotency_key, idempotency_scope, fingerprint, created_at) VALUES ('pre-job', 'pre.job', 1, ?, 'tenant', '{}', 'pending', 0, 0, 3, ?, ?, 'pre-k', ?, 'fp', ?)", LEGACY_TENANT, past, past, `tenant:${LEGACY_TENANT}`, past)
    await run("INSERT INTO schedules (id, job_type, job_version, tenant_id, scope, payload, cron_expression, timezone, enabled, paused, overlap_policy, misfire_policy, next_run_at) VALUES ('pre-schedule', 'pre.scheduled', 1, ?, 'tenant', '{}', '*/5 * * * *', 'UTC', 1, 0, 'allow', 'fire_now', ?)", LEGACY_TENANT, past)
    await run("INSERT INTO framework_workflows (id, workflow_type, workflow_version, execution_scope, status, current_step, variables, compensation_stack, revision, created_at_ms, updated_at_ms) VALUES ('pre-workflow', 'pre.flow', 1, ?, 'pending', 'a', '{}', '[]', 0, ?, ?)", JSON.stringify({ kind: "tenant", tenantId: LEGACY_TENANT }), past, past)
    const session = createDrizzleD1Adapter(drizzle(d1 as never) as never).repository
    jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
    scheduleStore = createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })
    workflowStore = new DrizzleD1WorkflowStore(d1 as never)
  })
  afterAll(async () => { await fixture?.close() })

  it("adds a nullable TEXT authority column to framework_workflows, jobs and schedules, keeps existing rows NULL; a second application is detected", async () => {
    expect(await all("SELECT name FROM pragma_table_info('jobs') WHERE name = 'authority'")).toEqual([])
    expect(await applyD1Migration(fixture.db, "0009_durable_execution_authority.sql")).toBe(true)
    expect(await applyD1Migration(fixture.db, "0009_durable_execution_authority.sql")).toBe(false)
    for (const table of ["framework_workflows", "jobs", "schedules"]) {
      expect(await all(`SELECT name, type, "notnull" AS required FROM pragma_table_info('${table}') WHERE name = 'authority'`)).toEqual([{ name: "authority", type: "TEXT", required: 0 }])
    }
    expect(await all("SELECT authority FROM jobs WHERE id = 'pre-job'")).toEqual([{ authority: null }])
    expect(await all("SELECT authority FROM schedules WHERE id = 'pre-schedule'")).toEqual([{ authority: null }])
    expect(await all("SELECT authority FROM framework_workflows WHERE id = 'pre-workflow'")).toEqual([{ authority: null }])
    expect(await all("SELECT migration_id FROM xonava_schema_version WHERE migration_id = '0009_durable_execution_authority'")).toHaveLength(1)
  })

  it("leaves a pre-existing job untouched, ignores the removed legacy option, and runs it only once its authority is backfilled", async () => {
    const requester = tenantRequester(LEGACY_TENANT)
    expect((await jobStore.getById({ id: "pre-job", requester }))!.authority ?? null).toBeNull()
    const seen: JobExecutionContext[] = []
    const registry = createJobRegistry()
    registry.register({ type: "pre.job", version: 1, scope: "tenant", maxAttempts: 3, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async (execution) => { seen.push(execution); return { success: true } } })
    const dispatch = (extra: Record<string, unknown>) => dispatchDueJobs({ store: jobStore, registry, workerId: "pre-runner", leaseDurationMs: 30_000, claimLimit: 5, requester, ...extra } as never)
    expect(await dispatch({})).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.getById({ id: "pre-job", requester })).toMatchObject({ status: "pending", currentAttempt: 0, lastError: null })
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // The removed legacyAuthority option has no effect: the row is still not claimed, run or consumed.
    expect(await dispatch({ legacyAuthority: { mode: "system-identity", identityId: "migration-bot" } })).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // Backfilling the column from a trusted source is the migration path: the job then runs as that stored authority.
    await run("UPDATE jobs SET authority = ? WHERE id = ?", encodeDurableExecutionAuthority(authorityFor({ kind: "tenant", tenantId: LEGACY_TENANT })), "pre-job")
    expect(await dispatch({})).toMatchObject({ succeeded: 1 })
    expect(seen[0]!.authority).toMatchObject({ source: "stored", identity: { actor: { id: "integration-actor" } }, scope: { kind: "tenant", tenantId: LEGACY_TENANT } })
  })

  it("reads a pre-existing workflow instance as having no authority", async () => {
    expect((await workflowStore.get("pre-workflow"))!.authority ?? null).toBeNull()
  })

  it("persists, reads back and runs authority for jobs, workflows and schedules", async () => {
    const backend: AuthorityBackend = {
      jobStore, workflowStore, scheduleStore,
      insertSchedule: async (row) => { await run("INSERT INTO schedules (id, job_type, job_version, tenant_id, scope, payload, cron_expression, timezone, enabled, paused, overlap_policy, misfire_policy, next_run_at, authority) VALUES (?, ?, ?, ?, 'tenant', '{}', '*/5 * * * *', 'UTC', 1, 0, 'allow', 'fire_now', ?, ?)", row.id, row.jobType, row.jobVersion, row.tenantId, Date.now() - 60_000, row.authority) },
      rawAuthority: async (table, id) => ((await all(`SELECT authority FROM ${table === "workflows" ? "framework_workflows" : table} WHERE id = ?`, id))[0]?.authority as string | null | undefined) ?? null,
      setRawAuthority: async (table, id, value) => { await run(`UPDATE ${table === "workflows" ? "framework_workflows" : table} SET authority = ? WHERE id = ?`, value, id) },
    }
    await runAuthorityScenarios(backend, "d1-auth")
  })

  it("an operation run through the pipeline enqueues a job and a workflow that run with exactly its identity and scope", async () => {
    // D1 has no interactive transactions, so a mutation is an atomic batch. The operation has no business rows, so a stub batch
    // provider stands in for the persistence port; the job and workflow stores are the real D1 stores.
    const persistence = {
      dialect: "cloudflare-d1",
      capabilities: { interactiveTransactions: false, atomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false },
      repository: () => ({}),
      executeAtomicBatch: async (plan: { items: readonly { kind: string }[] }) => plan.items.map((item) => ({ kind: item.kind, result: null })),
    }
    await assertOperationEnqueuesWithItsOwnAuthority({ persistence: persistence as never, jobStore, workflowStore, scheduleStore, shape: "atomic-batch" }, "d1-op")
  })
})
