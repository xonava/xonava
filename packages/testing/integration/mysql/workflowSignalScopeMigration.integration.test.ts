import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import {
  applyMySqlByteExactIdentifiersMigration, applyMySqlJobPartitionHeadIndexMigration, applyMySqlJobScopeKeyMigration, applyMySqlQuarantineAndRetentionMigration, applyMySqlScheduleFailureCountMigration,
  applyMySqlScheduleNextRunNullableMigration, applyMySqlSchemaVersionMigration, applyMySqlSignalBufferingMigration, applyMySqlWorkflowSignalScopeMigration, readMySqlMigrationStatements,
} from "../../fixtures/mysql/bootstrap.js"

// Own database: other suites share this server.
const DATABASE = uniqueMySqlDatabase("mig_signal_scope")
const EMPTY_DATABASE = uniqueMySqlDatabase("mig_signal_scope_none")

async function openDatabase(name: string): Promise<Pool> {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``)
  await admin.query(`CREATE DATABASE \`${name}\``)
  await admin.end()
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${name}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 6 })
}

// A database at 0008: workflow_signals still has `id` as its primary key.
describe("MySQL migration 0009_workflow_signal_scope", () => {
  let pool: Pool
  let empty: Pool

  beforeAll(async () => {
    pool = await openDatabase(DATABASE)
    empty = await openDatabase(EMPTY_DATABASE)
    // Every reference migration before 0009, in order.
    for (const statement of await readMySqlMigrationStatements("0001_framework.sql")) await pool.query(statement)
    await applyMySqlSignalBufferingMigration(pool)
    await applyMySqlScheduleNextRunNullableMigration(pool)
    await applyMySqlJobPartitionHeadIndexMigration(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool)
    await applyMySqlSchemaVersionMigration(pool)
    await applyMySqlScheduleFailureCountMigration(pool)
    await pool.query(`INSERT INTO workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,compensation_stack,waiting_signal) VALUES
      ('old-a','t',1,'{"kind":"tenant","tenantId":"t1"}','waiting','approve','{}','[]','go'), ('old-b','t',1,'{"kind":"tenant","tenantId":"t2"}','pending','approve','{}','[]',NULL)`)
    await pool.query(`INSERT INTO workflow_signals (id,instance_id,name,payload,seq) VALUES ('pre-1','old-a','other','{"n":1}',NULL),('pre-2','old-a','other','{"n":2}',NULL),('pre-3','old-b','go','{"n":3}',NULL)`)
    await pool.query("UPDATE workflow_signals SET consumed_at = UTC_TIMESTAMP(3), consumed_revision = 4 WHERE id = 'pre-1'")
  })
  afterAll(async () => {
    await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await empty.query(`DROP DATABASE IF EXISTS \`${EMPTY_DATABASE}\``)
    await pool.end()
    await empty.end()
  })

  const indexes = async () => (await pool.query<RowDataPacket[]>("SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflow_signals' GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME"))[0]
    .map((row) => [row.name, Number(row.nonUnique), row.cols])

  it("starts with the legacy global key: the same id on a second instance is rejected by the database", async () => {
    expect((await indexes()).find((row) => row[0] === "PRIMARY")).toEqual(["PRIMARY", 0, "id"])
    await expect(pool.query("INSERT INTO workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')")).rejects.toThrow(/Duplicate entry/)
  })

  it("swaps the primary key for (instance_id, id), keeps every row and its consumption state; the fixture applies it once", async () => {
    const select = "SELECT id,instance_id,name,payload,seq,delivered_at,consumed_at,consumed_revision FROM workflow_signals ORDER BY seq"
    const before = (await pool.query<RowDataPacket[]>(select))[0]
    expect(before).toHaveLength(3)
    expect(await applyMySqlWorkflowSignalScopeMigration(pool)).toBe(true)
    expect(await applyMySqlWorkflowSignalScopeMigration(pool)).toBe(false)
    expect((await pool.query<RowDataPacket[]>(select))[0]).toEqual(before)
    expect(await indexes()).toEqual([
      ["PRIMARY", 0, "instance_id,id"],
      ["workflow_signals_id_idx", 1, "id"],
      ["workflow_signals_pending_idx", 1, "instance_id,name,consumed_at,seq"],
      ["workflow_signals_seq_uq", 0, "seq"],
    ])
  })

  it("records itself in the schema version table", async () => {
    const statements = await readMySqlMigrationStatements("0009_workflow_signal_scope.sql")
    expect(statements).toHaveLength(2)
    expect(statements[1]).toBe("INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0009_workflow_signal_scope')")
    expect((await pool.query<RowDataPacket[]>("SELECT migration_id FROM xonava_schema_version WHERE migration_id = '0009_workflow_signal_scope'"))[0]).toHaveLength(1)
  })

  it("is skipped where the database has no workflow_signals table", async () => {
    expect(await applyMySqlWorkflowSignalScopeMigration(empty)).toBe(false)
  })

  it("accepts the same id on another instance and still rejects it twice on one instance", async () => {
    await pool.query("INSERT INTO workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')")
    await expect(pool.query("INSERT INTO workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')")).rejects.toThrow(/Duplicate entry/)
    await expect(pool.query("INSERT INTO workflow_signals (id,instance_id,name,payload) VALUES (NULL,'old-b','other','{}')")).rejects.toThrow(/cannot be null/)
    await pool.query("DELETE FROM workflow_signals WHERE id = 'pre-1' AND instance_id = 'old-b'")
  })

  it("lets the store deliver and consume per instance on the upgraded data, and enforce global dedupe against pre-upgrade receipts", async () => {
    // The store reads the columns later migrations add (closed receipts).
    await applyMySqlQuarantineAndRetentionMigration(pool)
    const store = new DrizzleMySqlWorkflowStore(pool)
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-a", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get("old-a")).toMatchObject({ status: "pending", resumeSignalId: "pre-3" })
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-1", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.getSignalById("old-a", "pre-3")).toMatchObject({ instanceId: "old-a" })
    expect(await store.getSignalById("old-b", "pre-3")).toMatchObject({ instanceId: "old-b" })
    const [rows] = await pool.query<RowDataPacket[]>("SELECT id,instance_id,consumed_at IS NOT NULL AS consumed FROM workflow_signals ORDER BY seq")
    expect(rows.map((row) => [row.id, row.instance_id, Number(row.consumed)])).toEqual([
      ["pre-1", "old-a", 1], ["pre-2", "old-a", 0], ["pre-3", "old-b", 0], ["pre-3", "old-a", 1], ["pre-2", "old-b", 0],
    ])
  })
})
