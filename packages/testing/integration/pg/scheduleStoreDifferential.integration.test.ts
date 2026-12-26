import { defineScheduleFencing } from "../shared/fencingContracts.js"
import pg from "pg"
import { afterAll, beforeAll, describe, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleJobStore, createDrizzleScheduleStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { assertCreatedScheduleMatchesHostWrittenRow, assertCreateRefusesWhatTheTableCannotHold } from "../shared/scheduleCreateScenarios.js"
import { assertConcurrentClaimInvariants, assertScheduleStoreMatchesReference, scaledTimeoutMs, type ScheduleDriver } from "../shared/scheduleStoreDifferential.js"
import {
  assertBadScheduleRowIsQuarantined, assertClaimWithoutNowUsesTheClock, assertDispatcherEnqueuesEachOccurrenceOnce, assertElapsedLeaseExpiryFencesOldOwner, assertLiveClaimsDoNotConsumeClaimLimit,
  assertConsecutiveFailuresBackOffAndResetOnSuccess, assertNullNextRunAtRetiresSchedule, assertRenewalNeverShortensLease, assertScheduleScopeKeysRoundTrip, assertStaleOwnerCannotChangeFailureCount, assertTenantTimezoneResolution,
} from "../shared/scheduleStoreDifferentialScenarios.js"

// Own schema: other suites share this server.
const SCHEMA = "df_schedules"
// The tables are the shipped ones: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs, schedules } = createPgFrameworkSchema({ schema: SCHEMA })

const without = (columns: Record<string, unknown>, missing: string[]) => Object.fromEntries(Object.entries(columns).filter(([key]) => !missing.includes(key)))

describe("PostgreSQL schedule store differential", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const config = { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }
  const jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  const driver: ScheduleDriver = {
    label: "pg", store: createDrizzleScheduleStore(session, config), nullableNextRunAt: true,
    dialect: {
      table: `${SCHEMA}.schedules`, leaseOwnerColumn: "lease_owner", param: (index) => `$${index}`, time: (ms) => (ms === null ? null : new Date(ms)), bool: (value) => value,
      fromTime: (value) => (value === null ? null : value instanceof Date ? value.getTime() : new Date(String(value)).getTime()), fromBool: (value) => Boolean(value),
    },
    run: async (sql, params) => { await pool.query(sql, params) },
    all: async (sql, params) => (await pool.query(sql, params)).rows as Array<Record<string, unknown>>,
  }

  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["schedules"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineScheduleFencing("postgres", () => driver)
  it("creates a schedule that is indistinguishable from the row a host writes", async () => { await assertCreatedScheduleMatchesHostWrittenRow(driver, createDrizzleScheduleStore(session, config)) })
  it("refuses to create a schedule the table cannot hold", async () => {
    await assertCreateRefusesWhatTheTableCannotHold(driver, (...missing) => createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: without(getTableColumns(schedules), missing) as never } }))
  })
  it("matches the reference store over random lifecycle sequences", async () => { await assertScheduleStoreMatchesReference(driver) }, scaledTimeoutMs(120_000))
  it("holds the claim invariants under concurrent workers", async () => { await assertConcurrentClaimInvariants(driver) }, scaledTimeoutMs(120_000))
  it("does not let live claims use up another worker's claim limit", async () => { await assertLiveClaimsDoNotConsumeClaimLimit(driver) })
  it("round-trips platform and system keys on claim and decodes key-less rows to the defaults", async () => { await assertScheduleScopeKeysRoundTrip(driver) })
  it("quarantines a row whose scope cannot be decoded, claims the rest of the batch, and claims the row again only after it is cleared", async () => { await assertBadScheduleRowIsQuarantined(driver) })
  it("never shortens a lease on renewal", async () => { await assertRenewalNeverShortensLease(driver) })
  it("claims by the real clock when no time is given", async () => { await assertClaimWithoutNowUsesTheClock(driver) })
  it("fences the old owner after a lease really runs out", async () => { await assertElapsedLeaseExpiryFencesOldOwner(driver) })
  it("retires a schedule advanced with no next occurrence", async () => { await assertNullNextRunAtRetiresSchedule(driver) })
  it("never lets a stale owner change the failure counter, and clamps it at the 32-bit maximum", async () => { await assertStaleOwnerCannotChangeFailureCount(driver) })
  it("resolves tenant time zones through the configured resolver", async () => {
    const resolving = createDrizzleScheduleStore(session, { ...config, resolveTenantTimezones: async (_db, tenantIds) => new Map(tenantIds.filter((id) => id === "tenant-1").map((id) => [id, "America/Chicago"])) })
    await assertTenantTimezoneResolution(driver, resolving)
  })
  it("enqueues each materialized occurrence exactly once across workers and crashes", async () => {
    await assertDispatcherEnqueuesEachOccurrenceOnce({
      driver, jobStore,
      jobKeys: async () => (await pool.query(`SELECT idempotency_key FROM ${SCHEMA}.jobs`)).rows.map((row) => row.idempotency_key as string),
      clearJobs: async () => { await pool.query(`DELETE FROM ${SCHEMA}.job_executions; DELETE FROM ${SCHEMA}.jobs`) },
    })
  }, 60_000)
  it("backs off by the count of consecutive failures and resets the count on success", async () => {
    await assertConsecutiveFailuresBackOffAndResetOnSuccess({ driver, jobStore, clearJobs: async () => { await pool.query(`DELETE FROM ${SCHEMA}.job_executions; DELETE FROM ${SCHEMA}.jobs`) } })
  })
})
