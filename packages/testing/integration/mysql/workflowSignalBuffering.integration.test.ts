import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, openMySqlFixture, uniqueMySqlDatabase } from "./database.js"
import { registerWorkflowSignalBufferingTests, type DbReceipt, type SignalBufferingHarness } from "../shared/workflowSignalBuffering.js"

const toReceipts = (rows: RowDataPacket[]): DbReceipt[] => rows.map((row) => ({ id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at != null, consumedRevision: row.consumed_revision == null ? null : Number(row.consumed_revision) }))
const scope = { kind: "tenant", tenantId: "t1" } as const

describe("MySQL buffered workflow signals", () => {
  let pool: Pool
  let harness: SignalBufferingHarness
  beforeAll(async () => {
    pool = (await openMySqlFixture()).pool
    harness = {
      store: new DrizzleMySqlWorkflowStore(pool),
      expireLease: async (id) => { await pool.query("UPDATE workflows SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ?", [id]) },
      receipts: async (ids) => toReceipts((await pool.query<RowDataPacket[]>("SELECT id,instance_id,name,seq,consumed_at,consumed_revision FROM workflow_signals WHERE instance_id IN (?) ORDER BY seq", [ids]))[0]),
    }
  })
  afterAll(() => pool.end())

  registerWorkflowSignalBufferingTests(() => harness, `sbmy${Date.now()}`)
})
