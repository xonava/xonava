import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineConcurrentLinearizability, defineConcurrentStorm, defineDispatcherAgainstStore } from "../shared/jobStoreDifferentialConcurrency.js"
import { defineLifecycleDifferential, defineLifecycleRegressions, printCoverage, type JobStoreDifferentialDriver, type RawJobRow } from "../shared/jobStoreDifferential.js"
import { defineJobFencing } from "../shared/fencingContracts.js"
import { defineJobFairness } from "../shared/jobFairness.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs } = createD1FrameworkSchema()

describe("D1 job store differential", () => {
  let fixture: D1Fixture
  const d1 = () => fixture.db
  // The store is created lazily so the Miniflare database exists by the time a property runs.
  const lazyStore = (history: "best_effort" | "required") => {
    let store: ReturnType<typeof createDrizzleJobStore> | undefined
    const get = () => (store ??= createDrizzleJobStore(createDrizzleD1Adapter(drizzle(d1() as never) as never).repository, { jobsTable: jobs, executionsTable: execs, executionHistory: history, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }))
    return new Proxy({} as ReturnType<typeof createDrizzleJobStore>, { get: (_target, property) => (get() as never)[property as never] && typeof (get() as never)[property as never] === "function" ? ((...args: unknown[]) => ((get() as never)[property as never] as (...a: unknown[]) => unknown)(...args)) : (get() as never)[property as never] })
  }
  const all = async (sql: string, ...params: unknown[]) => ((await d1().prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  const run = async (sql: string, ...params: unknown[]) => { await d1().prepare(sql).bind(...params).run() }
  const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
  const driverFor = (history: "best_effort" | "required"): JobStoreDifferentialDriver => ({
    label: `d1/${history}`,
    store: lazyStore(history),
    historyRequired: history === "required",
    expiredFinalAttemptError: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT",
    lifecycleRuns: 50,
    light: true,
    leaseTickMs: 600,
    claimReadbackMayLoseToCancel: true,
    reset: async () => { await run("DELETE FROM job_executions"); await run("DELETE FROM jobs") },
    expireLease: async (id) => { await run("UPDATE jobs SET lease_expires_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 3600000 WHERE id = ? AND status = 'running'", id) },
    clearScopeKey: async (id) => { await run("UPDATE jobs SET scope_key = NULL WHERE id = ?", id) },
    dump: async (): Promise<RawJobRow[]> => (await all("SELECT * FROM jobs")).map((r) => ({
      id: r.id as string, status: r.status as string, attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), priority: Number(r.priority),
      runAt: Number(r.run_at), nextAttemptAt: num(r.next_attempt_at), leaseOwner: r.lease_owner as string | null, claimToken: r.claim_token as string | null,
      leaseExpiresAt: num(r.lease_expires_at), lastError: r.last_error as string | null, resultPayload: r.result_payload, startedAt: num(r.started_at),
      completedAt: num(r.completed_at), partitionKey: r.partition_key as string | null, correlationId: r.correlation_id as string | null,
      idempotencyKey: r.idempotency_key as string | null, tenantId: r.tenant_id as string | null, scope: r.scope as string, scopeKey: (r.scope_key ?? null) as string | null, jobType: r.job_type as string,
      jobVersion: Number(r.job_version), payload: r.payload, metadata: r.metadata,
    })),
    executionsFor: async (jobIds) => (await all(`SELECT id, job_id, attempt, worker_id, status FROM job_executions WHERE job_id IN (${jobIds.map(() => "?").join(",")})`, ...jobIds)).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: Number(r.attempt), workerId: r.worker_id as string, status: r.status as string })),
    executions: async (ids) => (await all(`SELECT id, job_id, attempt, worker_id, status FROM job_executions WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids)).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: Number(r.attempt), workerId: r.worker_id as string, status: r.status as string })),
  })

  beforeAll(async () => {
    fixture = await openShippedD1Database(["jobs"])
  })
  afterAll(async () => { printCoverage("d1"); await fixture?.close() })

  defineJobFencing("d1", driverFor("best_effort"))
  defineJobFairness("d1", driverFor("best_effort"))
  defineLifecycleRegressions(driverFor("best_effort"))
  defineLifecycleDifferential(driverFor("best_effort"))
  defineLifecycleDifferential(driverFor("required"))
  defineConcurrentLinearizability(driverFor("best_effort"))
  defineConcurrentStorm(driverFor("best_effort"))
  defineDispatcherAgainstStore(driverFor("best_effort"))
})
