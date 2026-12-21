import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { applyMySqlQuarantineAndRetentionMigration, readMySqlMigrationStatements } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { mysqlPoolFor } from "./frameworkMigrations.js"

// Own database: other suites share this server.
const DATABASE = uniqueMySqlDatabase("mig_outbox_created_at")

describe("MySQL migration 0012: outbox created_at", () => {
  let pool: Pool
  const insert = (id: string, occurredAt: string) => pool.query("INSERT INTO outbox (id, idempotency_scope, idempotency_key, event_fingerprint, event_type, event_version, aggregate_type, aggregate_id, payload, occurred_at) VALUES (?, 's', ?, 'fp', 'e', 1, 'a', ?, '{}', ?)", [id, id, id, occurredAt])
  const createdAt = async () => Object.fromEntries(((await pool.query<RowDataPacket[]>("SELECT id, created_at, occurred_at, created_at <= UTC_TIMESTAMP(3) AS not_future FROM outbox ORDER BY id"))[0]).map((row) => [row.id, row]))

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    // The outbox table exactly as 0001 leaves it, holding rows written before the column existed.
    for (const statement of await readMySqlMigrationStatements("0001_framework.sql")) if (/^CREATE TABLE (IF NOT EXISTS )?outbox\b/.test(statement)) await pool.query(statement)
    await insert("old", "2020-01-02 03:04:05.678")
    await insert("future", "2999-01-01 00:00:00.000")
  })
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })

  it("starts without the column", async () => {
    expect((await pool.query<RowDataPacket[]>("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'outbox' AND COLUMN_NAME = 'created_at'"))[0]).toEqual([])
  })

  it("adds a NOT NULL created_at defaulting to UTC now, backfilling each row with the earlier of its occurred_at and now, once", async () => {
    expect(await applyMySqlQuarantineAndRetentionMigration(pool)).toBe(true)
    const [column] = await pool.query<RowDataPacket[]>("SELECT DATA_TYPE AS type, IS_NULLABLE AS nullable, DATETIME_PRECISION AS p, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'outbox' AND COLUMN_NAME = 'created_at'")
    expect(column.map((row) => ({ ...row }))).toEqual([{ type: "datetime", nullable: "NO", p: 3, dflt: "utc_timestamp(3)" }])
    const rows = await createdAt()
    expect(new Date(rows.old!.created_at as string).toISOString()).toBe(new Date(rows.old!.occurred_at as string).toISOString())
    expect(Number(rows.future!.not_future), "a future occurred_at never makes created_at a future time").toBe(1)
    // A row written later gets the default, and a second application changes nothing (the backfill does not run again).
    await insert("fresh", "2020-01-01 00:00:00.000")
    const before = await createdAt()
    expect(Math.abs(new Date(`${String(before.fresh!.created_at)}`).getTime() - Date.now())).toBeLessThan(60_000)
    expect(await applyMySqlQuarantineAndRetentionMigration(pool)).toBe(false)
    expect(JSON.stringify(await createdAt())).toBe(JSON.stringify(before))
  })
})
