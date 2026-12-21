import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlScheduleStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import {
  applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, applyMySqlQuarantineAndRetentionMigration, applyMySqlScheduleFailureCountMigration, applyMySqlScheduleNextRunNullableMigration, applyMySqlSchemaVersionMigration, readMySqlMigrationStatements,
} from "../../fixtures/mysql/bootstrap.js"

// Own databases: other suites share this server.
const DATABASE = uniqueMySqlDatabase("mig_schedule_failures")
const EMPTY_DATABASE = uniqueMySqlDatabase("mig_schedule_failures_none")
const insert = (id: string, extra: string) => `INSERT INTO schedules(id,scope,job_type,job_version,tenant_id,payload,cron_expression,timezone,overlap_policy,misfire_policy,next_run_at,last_status,last_error,worker_id,lease_expires_at,claim_token) VALUES('${id}','system','job',1,NULL,JSON_OBJECT(),'*/5 * * * *','UTC','allow','fire_now',${extra})`

async function openDatabase(name: string): Promise<Pool> {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``)
  await admin.query(`CREATE DATABASE \`${name}\``)
  await admin.end()
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${name}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 4 })
}

describe("MySQL migration 0008_schedule_failure_count", () => {
  let pool: Pool
  let empty: Pool

  beforeAll(async () => {
    pool = await openDatabase(DATABASE)
    empty = await openDatabase(EMPTY_DATABASE)
    // The schedules table exactly as 0001-0007 leave it, with the 0007 schema version table.
    for (const statement of await readMySqlMigrationStatements("0001_framework.sql")) if (/^(DROP TABLE IF EXISTS|CREATE TABLE) schedules\b/.test(statement)) await pool.query(statement)
    await applyMySqlScheduleNextRunNullableMigration(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["schedules"])
    await applyMySqlSchemaVersionMigration(pool)
    await pool.query(insert("idle", "TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP(3)),'fired',NULL,NULL,NULL,NULL"))
    await pool.query(insert("backing-off", "TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP(3)),'failed','boom',NULL,TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)),NULL"))
    await pool.query(insert("held", "TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP(3)),'running',NULL,'worker-9',TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)),'tok'"))
  })
  afterAll(async () => {
    await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await empty.query(`DROP DATABASE IF EXISTS \`${EMPTY_DATABASE}\``)
    await pool.end()
    await empty.end()
  })

  it("adds failure_count INT NOT NULL DEFAULT 0, giving every existing row 0; the fixture applies it once", async () => {
    expect(await applyMySqlScheduleFailureCountMigration(pool)).toBe(true)
    expect(await applyMySqlScheduleFailureCountMigration(pool)).toBe(false)
    const [column] = await pool.query<RowDataPacket[]>("SELECT DATA_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schedules' AND COLUMN_NAME='failure_count'")
    expect(column.map((row) => ({ ...row }))).toEqual([{ type: "int", nullable: "NO", dflt: "0" }])
    const [rows] = await pool.query<RowDataPacket[]>("SELECT id,failure_count,last_status,last_error,worker_id,claim_token FROM schedules ORDER BY id")
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id: "backing-off", failure_count: 0, last_status: "failed", last_error: "boom", worker_id: null, claim_token: null },
      { id: "held", failure_count: 0, last_status: "running", last_error: null, worker_id: "worker-9", claim_token: "tok" },
      { id: "idle", failure_count: 0, last_status: "fired", last_error: null, worker_id: null, claim_token: null },
    ])
    await pool.query(insert("written-later", "UTC_TIMESTAMP(3),NULL,NULL,NULL,NULL,NULL"))
    const [later] = await pool.query<RowDataPacket[]>("SELECT failure_count FROM schedules WHERE id='written-later'")
    expect(later.map((row) => ({ ...row }))).toEqual([{ failure_count: 0 }])
    await expect(pool.query("UPDATE schedules SET failure_count=NULL WHERE id='idle'")).rejects.toThrow(/cannot be null/)
    const [recorded] = await pool.query<RowDataPacket[]>("SELECT migration_id FROM xonava_schema_version WHERE migration_id='0008_schedule_failure_count'")
    expect(recorded).toHaveLength(1)
  })

  it("re-applying the raw file fails loudly instead of changing anything (apply it once)", async () => {
    const [statement] = await readMySqlMigrationStatements("0008_schedule_failure_count.sql")
    await expect(pool.query(statement!)).rejects.toThrow(/Duplicate column name/)
  })

  it("is skipped by the fixture where the database has no schedules table", async () => {
    expect(await applyMySqlScheduleFailureCountMigration(empty)).toBe(false)
  })

  it("lets the store count failures on migrated rows", async () => {
    await applyMySqlQuarantineAndRetentionMigration(pool)
    const store = new DrizzleMySqlScheduleStore(pool)
    const now = new Date()
    const [claim] = await store.claimDueSchedules({ workerId: "w1", limit: 1, now, leaseDurationMs: 60_000 })
    expect(claim).toMatchObject({ scheduleId: "idle", consecutiveFailures: 0 })
    await expect(store.advanceSchedule({ scheduleId: "idle", fence: claim!.fence!, nextRunAt: claim!.nextRunAt, lastRunAt: now, lastStatus: "failed", retryAt: now })).resolves.toBe(true)
    const [rows] = await pool.query<RowDataPacket[]>("SELECT failure_count FROM schedules WHERE id='idle'")
    expect(rows.map((row) => ({ ...row }))).toEqual([{ failure_count: 1 }])
  })
})
