import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { applyD1Migration } from "../../fixtures/d1/bootstrap.js"

// Own Miniflare instance: the fixture database (bootstrapped with every migration) has no schedules table, as in production
// the table belongs to the deployment. This suite creates it in its pre-0007 shape and applies 0007 on top.
const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: integer("enabled", { mode: "boolean" }), paused: integer("paused", { mode: "boolean" }),
  overlapPolicy: text("overlap_policy"), misfirePolicy: text("misfire_policy"), nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"),
  lastError: text("last_error"), leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: integer("quarantined_at", { mode: "timestamp_ms" }), quarantineReason: text("quarantine_reason"),
})
const PRE_0007 = "CREATE TABLE schedules (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, job_version INTEGER NOT NULL, tenant_id TEXT, scope TEXT NOT NULL, scope_key TEXT, payload TEXT NOT NULL, cron_expression TEXT NOT NULL, timezone TEXT NOT NULL, enabled INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, overlap_policy TEXT NOT NULL, misfire_policy TEXT NOT NULL, next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, quarantined_at INTEGER, quarantine_reason TEXT)"
const insert = "INSERT INTO schedules (id, job_type, job_version, scope, payload, cron_expression, timezone, enabled, overlap_policy, misfire_policy, next_run_at, last_status, last_error, lease_owner, lease_expires_at, claim_token) VALUES (?, 'job', 1, 'system', '{}', '*/5 * * * *', 'UTC', 1, 'allow', 'fire_now', ?, ?, ?, ?, ?, ?)"

describe("D1 migration 0007_schedule_failure_count", () => {
  let fixture: D1Fixture

  beforeAll(async () => {
    fixture = await openD1Fixture()
    const d1 = fixture.db
    // The fixture bootstrap already ran 0007 against a database without a schedules table: it was skipped, not failed.
    // 0010 (applied by the bootstrap) created the shipped schedules table; this suite starts from the pre-0007 shape.
    await d1.exec("DROP TABLE IF EXISTS schedules")
    await d1.exec(PRE_0007)
    const past = Date.now() - 60_000
    const later = Date.now() + 3_600_000
    await d1.prepare(insert).bind("idle", past, "fired", null, null, null, null).run()
    await d1.prepare(insert).bind("backing-off", past, "failed", "boom", null, later, null).run()
    await d1.prepare(insert).bind("held", past, "running", null, "worker-9", later, "tok").run()
  })
  afterAll(async () => { await fixture?.close() })

  it("adds failure_count INTEGER NOT NULL DEFAULT 0, quarantined_at INTEGER, quarantine_reason TEXT, giving every existing row 0; a second application is detected", async () => {
    const d1 = fixture.db
    expect(await applyD1Migration(d1, "0007_schedule_failure_count.sql")).toBe(true)
    expect(await applyD1Migration(d1, "0007_schedule_failure_count.sql")).toBe(false)
    const columns = (await d1.prepare("SELECT name, type, \"notnull\" AS required, dflt_value AS dflt FROM pragma_table_info('schedules') WHERE name = 'failure_count'").all<Record<string, unknown>>()).results
    expect(columns).toEqual([{ name: "failure_count", type: "INTEGER", required: 1, dflt: "0" }])
    const rows = (await d1.prepare("SELECT id, failure_count, last_status, last_error, lease_owner, claim_token FROM schedules ORDER BY id").all<Record<string, unknown>>()).results
    expect(rows).toEqual([
      { id: "backing-off", failure_count: 0, last_status: "failed", last_error: "boom", lease_owner: null, claim_token: null },
      { id: "held", failure_count: 0, last_status: "running", last_error: null, lease_owner: "worker-9", claim_token: "tok" },
      { id: "idle", failure_count: 0, last_status: "fired", last_error: null, lease_owner: null, claim_token: null },
    ])
    await d1.prepare(insert).bind("written-later", Date.now(), null, null, null, null, null).run()
    expect((await d1.prepare("SELECT failure_count FROM schedules WHERE id = 'written-later'").all<Record<string, unknown>>()).results).toEqual([{ failure_count: 0 }])
    await expect(d1.prepare("UPDATE schedules SET failure_count = NULL WHERE id = 'idle'").run()).rejects.toThrow(/NOT NULL/)
    expect((await d1.prepare("SELECT migration_id FROM xonava_schema_version WHERE migration_id = '0007_schedule_failure_count'").all<Record<string, unknown>>()).results).toHaveLength(1)
  })

  it("lets the store count failures on migrated rows", async () => {
    const d1 = fixture.db
    const store = createDrizzleScheduleStore(createDrizzleD1Adapter(drizzle(d1 as never) as never).repository, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })
    const now = new Date()
    const [claim] = await store.claimDueSchedules({ workerId: "w1", limit: 1, now, leaseDurationMs: 60_000 })
    expect(claim).toMatchObject({ scheduleId: "idle", consecutiveFailures: 0 })
    await expect(store.advanceSchedule({ scheduleId: "idle", workerId: "w1", claimToken: claim!.claimToken, nextRunAt: claim!.nextRunAt, lastRunAt: now, lastStatus: "failed", retryAt: now })).resolves.toBe(true)
    expect((await d1.prepare("SELECT failure_count FROM schedules WHERE id = 'idle'").all<Record<string, unknown>>()).results).toEqual([{ failure_count: 1 }])
  })
})
