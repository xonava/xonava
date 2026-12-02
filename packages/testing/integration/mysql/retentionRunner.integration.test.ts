import { afterAll, beforeAll, describe } from "vitest"
import type { RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, createDrizzleMySqlAuditRetention } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { defineRetentionRunnerScenarios } from "../shared/retentionRunner.js"

const audit = mysqlTable("df_retention_runner_audit", { id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull(), action: varchar("action", { length: 100 }).notNull() })

describe("MySQL retention runner", () => {
  let fixture: Awaited<ReturnType<typeof openMySqlFixture>>
  beforeAll(async () => {
    fixture = await openMySqlFixture()
    await fixture.pool.query("DROP TABLE IF EXISTS df_retention_runner_audit")
    await fixture.pool.query("CREATE TABLE df_retention_runner_audit (id VARCHAR(100) PRIMARY KEY, created_at DATETIME(3) NOT NULL, action VARCHAR(100) NOT NULL) ENGINE=InnoDB")
  })
  afterAll(async () => {
    await fixture.pool.query("DROP TABLE IF EXISTS df_retention_runner_audit")
    await fixture.pool.end()
  })
  // The scenarios are defined inside the suite so the fixture exists when each test runs; the driver reads it lazily.
  const lazy = <T extends object>(make: () => T): T => new Proxy({} as T, { get: (_target, key) => (make() as Record<PropertyKey, unknown>)[key] })
  const pool = () => fixture.pool
  defineRetentionRunnerScenarios({
    label: "mysql",
    jobStore: lazy(() => new DrizzleMySqlJobStore(pool())) as never,
    scheduleStore: lazy(() => new DrizzleMySqlScheduleStore(pool())),
    audit: lazy(() => createDrizzleMySqlAuditRetention(drizzle(pool()) as never, audit)),
    reset: async () => { for (const table of ["job_progress", "job_executions", "jobs", "schedules", "df_retention_runner_audit"]) await pool().query(`DELETE FROM \`${table}\``) },
    ageJob: async (id) => { await pool().query("UPDATE jobs SET completed_at = UTC_TIMESTAMP(3) - INTERVAL 3 DAY WHERE id = ? AND completed_at IS NOT NULL", [id]) },
    insertAudit: async (id, ageMs) => { await pool().query("INSERT INTO df_retention_runner_audit (id, created_at, action) VALUES (?, TIMESTAMPADD(MICROSECOND, ? * -1000, UTC_TIMESTAMP(3)), 'update')", [id, ageMs]) },
    auditIds: async () => ((await pool().query("SELECT id FROM df_retention_runner_audit ORDER BY id"))[0] as { id: string }[]).map((row) => row.id),
    insertSchedule: async (row) => { await pool().query("INSERT INTO schedules(id,scope,job_type,job_version,tenant_id,payload,cron_expression,timezone,overlap_policy,misfire_policy,next_run_at,authority) VALUES(?,'system',?,1,NULL,?,'0 * * * *','UTC','allow','fire_now',TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP(3)),?)", [row.id, row.jobType, JSON.stringify(row.payload), row.authority]) },
    readSchedule: async (id) => { const [rows] = await pool().query<RowDataPacket[]>("SELECT last_status FROM schedules WHERE id=?", [id]); return { lastStatus: rows[0]!.last_status as string | null } },
  })
})
