import { describe, expect, it } from "vitest"
import { jobFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { getTableColumns } from "drizzle-orm"
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { ConfigurationError, ConflictError, encodeExecutionScopeId } from "@xonava/core/domain"

import { createDrizzleJobStore } from "../drizzleJobStore"
import { createScriptedDb, renderSql, type ScriptedHandler, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const jobs = pgTable("platform_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: timestamp("run_at"), nextAttemptAt: timestamp("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: timestamp("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"),
  fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"),
  createdAt: timestamp("created_at"), startedAt: timestamp("started_at"), completedAt: timestamp("completed_at"), partitionKey: text("partition_key"),
})
const executions = pgTable("platform_job_executions", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"),
  startedAt: timestamp("started_at"), finishedAt: timestamp("finished_at"),
})
const jobColumns = getTableColumns(jobs) as Record<string, unknown>
const execColumns = getTableColumns(executions) as Record<string, unknown>

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")

const tenantScopeId = (tenantId: string): string => encodeExecutionScopeId({ kind: "tenant", tenantId })
const SYSTEM_SCOPE_ID = encodeExecutionScopeId({ kind: "system", systemKey: "framework" })
const PLATFORM_SCOPE_ID = encodeExecutionScopeId({ kind: "platform", platformKey: "default" })
const system = { scope: "system" } as never
const platform = { scope: "platform", actorId: "p" } as never
const tenant = (tenantId: string) => ({ scope: "tenant", tenantId, actorId: "u" }) as never
const baseJob = { jobType: "mail", jobVersion: 1, payload: { a: 1 }, executionScope: { kind: "system", systemKey: "framework" }, maxAttempts: 3, runAt: RUN_AT }
const jobRow = (overrides: Record<string, unknown> = {}) => ({
  id: "j1", jobType: "mail", jobVersion: 1, tenantId: null, scope: "system", scopeKey: null, payload: '{"a":1}', status: "pending", priority: 0, attempts: 0, maxAttempts: 3,
  runAt: RUN_AT, nextAttemptAt: RUN_AT, leaseOwner: null, leaseExpiresAt: null, claimToken: null, idempotencyKey: null, fingerprint: "v1:abc", correlationId: null,
  lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: RUN_AT, startedAt: null, completedAt: null, ...overrides,
})

interface BuildOptions { history?: "best_effort" | "required"; atomic?: (request: Record<string, unknown>) => unknown; jobsMap?: Record<string, unknown>; execMap?: Record<string, unknown> }
function build(handler: ScriptedHandler, options: BuildOptions = {}) {
  const scripted = createScriptedDb("pg", handler, options.atomic ? { atomicJobTransition: options.atomic } : {})
  const store = createDrizzleJobStore(scripted.db as never, {
    jobsTable: jobs, executionsTable: executions,
    ...(options.history ? { executionHistory: options.history } : {}),
    columnMap: { jobs: (options.jobsMap ?? jobColumns) as never, executions: (options.execMap ?? execColumns) as never },
  })
  return { store, ops: scripted.ops }
}
const affected = (rowCount: number) => ({ rowCount })
const norm = (sql: string | undefined) => (sql ?? "").replace(/\s+/g, " ")
const whereOf = (op: ScriptedOp | undefined) => ({ sql: norm(op?.where?.sql), params: op?.where?.params })
const J = '"platform_jobs".'

describe("job store admin port statements", () => {
  it("lists newest first inside the requester's scope with every filter and a cursor, fetching one extra row", async () => {
    const f = build(() => [jobRow({ id: "j3" }), jobRow({ id: "j2" }), jobRow({ id: "j1" })])
    const page = await f.store.list({ requester: tenant("t1"), status: "failed", jobType: "mail", cursor: "j9", limit: 2 })
    expect(page.jobs.map((job) => job.id)).toEqual(["j3", "j2"])
    expect(page.nextCursor).toBe("j2")
    expect(whereOf(f.ops[0])).toEqual({ sql: `(${J}"scope" = $1 and ${J}"tenant_id" = $2 and ${J}"status" = $3 and ${J}"job_type" = $4 and ${J}"id" < $5)`, params: ["tenant", "t1", "failed", "mail", "j9"] })
    expect(norm(f.ops[0]!.orderBy!.sql)).toBe(`${J}"id" desc`)
    expect(f.ops[0]).toMatchObject({ limit: 3, offset: 0 })
    const last = await build(() => [jobRow()]).store.list({ requester: system })
    expect(last.nextCursor).toBeNull()
  })

  it("lists unfiltered for a system requester without optional conditions", async () => {
    const f = build(() => [])
    expect(await f.store.list({ requester: system })).toEqual({ jobs: [], nextCursor: null })
    expect(whereOf(f.ops[0])).toEqual({ sql: `${J}"scope" = $1`, params: ["system"] })
    expect(f.ops[0]).toMatchObject({ limit: 51 })
    await expect(f.store.list({ requester: system, limit: 201 })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("requeues with one guarded update that resets the attempt and clears the lease", async () => {
    const f = build(() => ({ rowCount: 1 }))
    expect(await f.store.requeue({ jobId: "j1", requester: tenant("t1") })).toEqual({ applied: true })
    const op = f.ops[0]!
    expect(op.kind).toBe("update")
    expect(op.set).toMatchObject({ status: "pending", attempts: 0, startedAt: null, completedAt: null, resultPayload: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    expect(whereOf(op)).toEqual({ sql: `(${J}"id" = $1 and ${J}"status" in ($2, $3) and ${J}"scope" = $4 and ${J}"tenant_id" = $5)`, params: ["j1", "failed", "dead_letter", "tenant", "t1"] })
    expect(await build(() => ({ rowCount: 0 })).store.requeue({ jobId: "j1", requester: system })).toEqual({ applied: false, reason: "INVALID_STATE" })
  })
})
