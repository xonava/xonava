import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleScheduleStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { readPostgresMigration } from "../../fixtures/postgres/bootstrap.js"

// Own schemas: other suites share this server.
const SCHEMA = "mig_schedule_failures"
const EMPTY_SCHEMA = "mig_schedule_failures_none"
const s = pgSchema(SCHEMA)
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const schedules = s.table("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: boolean("enabled"), paused: boolean("paused"), overlapPolicy: text("overlap_policy"),
  misfirePolicy: text("misfire_policy"), nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"), quarantinedAt: ts("quarantined_at"), quarantineReason: text("quarantine_reason"),
})
// The schedules table as deployments declared it before 0007 (no failure_count), with the 0006 schema version table.
const PRE_0007 = `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; DROP SCHEMA IF EXISTS ${EMPTY_SCHEMA} CASCADE; CREATE SCHEMA ${EMPTY_SCHEMA};
CREATE TABLE ${SCHEMA}.schedules(id text primary key, job_type text NOT NULL, job_version int NOT NULL, tenant_id text, scope text NOT NULL, scope_key text, payload text NOT NULL, cron_expression text NOT NULL, timezone text NOT NULL, enabled boolean NOT NULL, paused boolean NOT NULL DEFAULT false, overlap_policy text NOT NULL, misfire_policy text NOT NULL, next_run_at timestamptz, last_run_at timestamptz, last_status text, last_error text, lease_owner text, lease_expires_at timestamptz, claim_token text, quarantined_at timestamptz, quarantine_reason text);`
const insert = (id: string, extra: string) => `INSERT INTO ${SCHEMA}.schedules(id, job_type, job_version, scope, payload, cron_expression, timezone, enabled, overlap_policy, misfire_policy, next_run_at, last_status, last_error, lease_owner, lease_expires_at, claim_token) VALUES ('${id}', 'job', 1, 'system', '{}', '*/5 * * * *', 'UTC', true, 'allow', 'fire_now', ${extra})`

describe("PostgreSQL migration 0007_schedule_failure_count", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })

  beforeAll(async () => {
    await pool.query(PRE_0007)
    for (const schema of [SCHEMA, EMPTY_SCHEMA]) await pool.query(await readPostgresMigration("0006_schema_version.sql", schema))
    await pool.query(insert("idle", "now() - interval '1 minute', 'fired', NULL, NULL, NULL, NULL"))
    await pool.query(insert("backing-off", "now() - interval '1 minute', 'failed', 'boom', NULL, now() + interval '1 hour', NULL"))
    await pool.query(insert("held", "now() - interval '1 minute', 'running', NULL, 'worker-9', now() + interval '1 hour', 'tok'"))
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; DROP SCHEMA IF EXISTS ${EMPTY_SCHEMA} CASCADE`); await pool.end() })

  it("adds failure_count integer NOT NULL DEFAULT 0, giving every existing row 0, and is safe to re-run", async () => {
    const migration = await readPostgresMigration("0007_schedule_failure_count.sql", SCHEMA)
    await pool.query(migration)
    await pool.query(migration)
    const column = await pool.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'schedules' AND column_name = 'failure_count'", [SCHEMA])
    expect(column.rows).toEqual([{ data_type: "integer", is_nullable: "NO", column_default: "0" }])
    const rows = await pool.query(`SELECT id, failure_count, last_status, last_error, lease_owner, claim_token FROM ${SCHEMA}.schedules ORDER BY id`)
    expect(rows.rows).toEqual([
      { id: "backing-off", failure_count: 0, last_status: "failed", last_error: "boom", lease_owner: null, claim_token: null },
      { id: "held", failure_count: 0, last_status: "running", last_error: null, lease_owner: "worker-9", claim_token: "tok" },
      { id: "idle", failure_count: 0, last_status: "fired", last_error: null, lease_owner: null, claim_token: null },
    ])
    await pool.query(insert("written-later", "now(), NULL, NULL, NULL, NULL, NULL"))
    expect((await pool.query(`SELECT failure_count FROM ${SCHEMA}.schedules WHERE id = 'written-later'`)).rows).toEqual([{ failure_count: 0 }])
    await expect(pool.query(`UPDATE ${SCHEMA}.schedules SET failure_count = NULL WHERE id = 'idle'`)).rejects.toThrow(/null value/)
    expect((await pool.query(`SELECT migration_id FROM ${SCHEMA}.xonava_schema_version WHERE migration_id = '0007_schedule_failure_count'`)).rows).toHaveLength(1)
  })

  it("only records itself where the deployment has no schedules table", async () => {
    await pool.query(await readPostgresMigration("0007_schedule_failure_count.sql", EMPTY_SCHEMA))
    expect((await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [EMPTY_SCHEMA])).rows).toEqual([{ table_name: "xonava_schema_version" }])
    expect((await pool.query(`SELECT migration_id FROM ${EMPTY_SCHEMA}.xonava_schema_version WHERE migration_id = '0007_schedule_failure_count'`)).rows).toHaveLength(1)
  })

  it("lets the store count failures on migrated rows", async () => {
    const store = createDrizzleScheduleStore(createPgSession(drizzle(pool) as never), { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })
    const now = new Date()
    const [claim] = await store.claimDueSchedules({ workerId: "w1", limit: 1, now, leaseDurationMs: 60_000 })
    expect(claim).toMatchObject({ scheduleId: "idle", consecutiveFailures: 0 })
    await expect(store.advanceSchedule({ scheduleId: "idle", workerId: "w1", claimToken: claim!.claimToken, nextRunAt: claim!.nextRunAt, lastRunAt: now, lastStatus: "failed", retryAt: now })).resolves.toBe(true)
    expect((await pool.query(`SELECT failure_count FROM ${SCHEMA}.schedules WHERE id = 'idle'`)).rows).toEqual([{ failure_count: 1 }])
  })
})
