import { defineScheduleFencing } from "../shared/fencingContracts.js"
import { afterAll, beforeAll, describe, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { assertCreatedScheduleMatchesHostWrittenRow, assertCreateRefusesWhatTheTableCannotHold } from "../shared/scheduleCreateScenarios.js"
import { assertConcurrentClaimInvariants, assertScheduleStoreMatchesReference, scaledTimeoutMs, type ScheduleDriver } from "../shared/scheduleStoreDifferential.js"
import {
  assertBadScheduleRowIsQuarantined, assertClaimWithoutNowUsesTheClock, assertDispatcherEnqueuesEachOccurrenceOnce, assertElapsedLeaseExpiryFencesOldOwner, assertLiveClaimsDoNotConsumeClaimLimit,
  assertConsecutiveFailuresBackOffAndResetOnSuccess, assertNullNextRunAtRetiresSchedule, assertRenewalNeverShortensLease, assertScheduleScopeKeysRoundTrip, assertStaleOwnerCannotChangeFailureCount, assertTenantTimezoneResolution,
} from "../shared/scheduleStoreDifferentialScenarios.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs, schedules } = createD1FrameworkSchema()

const without = (columns: Record<string, unknown>, missing: string[]) => Object.fromEntries(Object.entries(columns).filter(([key]) => !missing.includes(key)))

describe("D1 schedule store differential", () => {
  let fixture: D1Fixture
  let driver: ScheduleDriver
  let resolving: ReturnType<typeof createDrizzleScheduleStore>
  let session: ReturnType<typeof createDrizzleD1Adapter>["repository"]
  let jobStore: ReturnType<typeof createDrizzleJobStore>
  let jobKeys: () => Promise<string[]>
  let clearJobs: () => Promise<void>

  beforeAll(async () => {
    fixture = await openShippedD1Database(["schedules"])
    const d1 = fixture.db
    session = createDrizzleD1Adapter(drizzle(d1 as never) as never).repository
    const config = { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }
    jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
    resolving = createDrizzleScheduleStore(session, { ...config, resolveTenantTimezones: async (_db, tenantIds) => new Map(tenantIds.filter((id) => id === "tenant-1").map((id) => [id, "America/Chicago"])) })
    driver = {
      label: "d1", store: createDrizzleScheduleStore(session, config), nullableNextRunAt: true, slowRoundTrips: true,
      dialect: {
        table: "schedules", leaseOwnerColumn: "lease_owner", param: () => "?", time: (ms) => ms, bool: (value) => (value ? 1 : 0),
        fromTime: (value) => (value === null ? null : Number(value)), fromBool: (value) => Number(value) === 1,
      },
      run: async (sql, params) => { await d1.prepare(sql).bind(...params).run() },
      runMany: async (statements) => { await d1.batch(statements.map((statement) => d1.prepare(statement.sql).bind(...statement.params))) },
      all: async (sql, params) => (await d1.prepare(sql).bind(...params).all<Record<string, unknown>>()).results,
    }
    jobKeys = async () => (await d1.prepare("SELECT idempotency_key FROM jobs").all<{ idempotency_key: string }>()).results.map((row: { idempotency_key: string }) => row.idempotency_key)
    clearJobs = async () => { await d1.exec("DELETE FROM job_executions"); await d1.exec("DELETE FROM jobs") }
  })
  afterAll(async () => { await fixture?.close() })

  defineScheduleFencing("d1", () => driver)
  it("creates a schedule that is indistinguishable from the row a host writes", async () => { await assertCreatedScheduleMatchesHostWrittenRow(driver, createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })) })
  it("refuses to create a schedule the table cannot hold", async () => {
    await assertCreateRefusesWhatTheTableCannotHold(driver, (...missing) => createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: without(getTableColumns(schedules), missing) as never } }))
  })
  it("matches the reference store over random lifecycle sequences", async () => { await assertScheduleStoreMatchesReference(driver) }, scaledTimeoutMs(240_000))
  it("holds the claim invariants under concurrent workers", async () => { await assertConcurrentClaimInvariants(driver) }, scaledTimeoutMs(240_000))
  it("does not let live claims use up another worker's claim limit", async () => { await assertLiveClaimsDoNotConsumeClaimLimit(driver) })
  it("round-trips platform and system keys on claim and decodes key-less rows to the defaults", async () => { await assertScheduleScopeKeysRoundTrip(driver) })
  it("quarantines a row whose scope cannot be decoded, claims the rest of the batch, and claims the row again only after it is cleared", async () => { await assertBadScheduleRowIsQuarantined(driver) })
  it("never shortens a lease on renewal", async () => { await assertRenewalNeverShortensLease(driver) })
  it("claims by the real clock when no time is given", async () => { await assertClaimWithoutNowUsesTheClock(driver) })
  it("fences the old owner after a lease really runs out", async () => { await assertElapsedLeaseExpiryFencesOldOwner(driver) })
  it("retires a schedule advanced with no next occurrence", async () => { await assertNullNextRunAtRetiresSchedule(driver) })
  it("never lets a stale owner change the failure counter, and clamps it at the 32-bit maximum", async () => { await assertStaleOwnerCannotChangeFailureCount(driver) })
  it("resolves tenant time zones through the configured resolver", async () => { await assertTenantTimezoneResolution(driver, resolving) })
  it("enqueues each materialized occurrence exactly once across workers and crashes", async () => {
    await assertDispatcherEnqueuesEachOccurrenceOnce({ driver, jobStore, jobKeys, clearJobs })
  }, 120_000)
  it("backs off by the count of consecutive failures and resets the count on success", async () => {
    await assertConsecutiveFailuresBackOffAndResetOnSuccess({ driver, jobStore, clearJobs })
  }, 60_000)
})
