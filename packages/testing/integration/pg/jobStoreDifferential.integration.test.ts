import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleJobStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineConcurrentLinearizability, defineConcurrentStorm, defineDispatcherAgainstStore } from "../shared/jobStoreDifferentialConcurrency.js"
import { defineLifecycleDifferential, defineLifecycleRegressions, printCoverage, type JobStoreDifferentialDriver, type RawJobRow } from "../shared/jobStoreDifferential.js"
import { defineJobFencing } from "../shared/fencingContracts.js"
import { defineJobFairness } from "../shared/jobFairness.js"

// The tables are the shipped ones: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const SCHEMA = "df_jobs"
const { jobs, jobExecutions: execs } = createPgFrameworkSchema({ schema: SCHEMA })

const ms = (value: unknown): number | null => (value === null || value === undefined ? null : new Date(value as string).getTime())

describe("PostgreSQL job store differential", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Record<string, unknown>[]
  const driverFor = (history: "best_effort" | "required"): JobStoreDifferentialDriver => ({
    label: `postgres/${history}`,
    store: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: history, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }),
    historyRequired: history === "required",
    expiredFinalAttemptError: "Lease expired on final attempt",
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions`) },
    expireLease: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET lease_expires_at = now() - interval '1 hour' WHERE id = $1 AND status = 'running'`, [id]) },
    clearScopeKey: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET scope_key = NULL WHERE id = $1`, [id]) },
    dump: async (): Promise<RawJobRow[]> => (await q(`SELECT * FROM ${SCHEMA}.jobs`)).map((r) => ({
      id: r.id as string, status: r.status as string, attempts: r.attempts as number, maxAttempts: r.max_attempts as number, priority: r.priority as number,
      runAt: ms(r.run_at)!, nextAttemptAt: ms(r.next_attempt_at), leaseOwner: r.lease_owner as string | null, claimToken: r.claim_token as string | null,
      leaseExpiresAt: ms(r.lease_expires_at), lastError: r.last_error as string | null, resultPayload: r.result_payload, startedAt: ms(r.started_at),
      completedAt: ms(r.completed_at), partitionKey: r.partition_key as string | null, correlationId: r.correlation_id as string | null,
      idempotencyKey: r.idempotency_key as string | null, tenantId: r.tenant_id as string | null, scope: r.scope as string, scopeKey: (r.scope_key ?? null) as string | null, jobType: r.job_type as string,
      jobVersion: r.job_version as number, payload: r.payload, metadata: r.metadata,
    })),
    executionsFor: async (jobIds) => (await q(`SELECT id, job_id, attempt, worker_id, status FROM ${SCHEMA}.job_executions WHERE job_id = ANY($1)`, [jobIds])).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
    executions: async (ids) => (await q(`SELECT id, job_id, attempt, worker_id, status FROM ${SCHEMA}.job_executions WHERE id = ANY($1)`, [ids])).map((r) => ({ id: r.id as string, jobId: r.job_id as string, attempt: r.attempt as number, workerId: r.worker_id as string, status: r.status as string })),
  })

  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["jobs"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineJobFencing("postgres", driverFor("best_effort"))
  defineJobFairness("postgres", driverFor("best_effort"))
  defineLifecycleRegressions(driverFor("best_effort"))
  defineLifecycleDifferential(driverFor("best_effort"))
  defineLifecycleDifferential(driverFor("required"))
  defineConcurrentLinearizability(driverFor("best_effort"))
  defineConcurrentLinearizability(driverFor("required"))
  defineConcurrentStorm(driverFor("best_effort"))
  defineDispatcherAgainstStore(driverFor("best_effort"))
  afterAll(() => { printCoverage("pg") })
})
