import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { registerWorkflowSignalClosingTests, type ClosingReceipt, type SignalClosingHarness } from "../shared/workflowSignalClosing.js"

const toReceipts = (rows: RowDataPacket[]): ClosingReceipt[] => rows.map((row) => ({
  id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at != null,
  closedReason: row.closed_reason == null ? null : String(row.closed_reason), closed: row.closed_at != null,
}))

describe("MySQL closed workflow signal receipts", () => {
  let pool: Pool
  let harness: SignalClosingHarness
  beforeAll(async () => {
    pool = (await openMySqlFixture()).pool
    harness = {
      store: new DrizzleMySqlWorkflowStore(pool),
      receipts: async (ids) => toReceipts((await pool.query<RowDataPacket[]>("SELECT id,instance_id,name,seq,consumed_at,closed_at,closed_reason FROM workflow_signals WHERE instance_id IN (?) ORDER BY seq", [ids]))[0]),
      age: async (instanceId, signalId, field, ageMs) => {
        await pool.query(`UPDATE workflow_signals SET ${field}_at = TIMESTAMPADD(MICROSECOND, -? * 1000, UTC_TIMESTAMP(3)) WHERE instance_id = ? AND id = ?`, [ageMs, instanceId, signalId])
      },
    }
  })
  afterAll(() => pool.end())

  registerWorkflowSignalClosingTests(() => harness, `scmy${Date.now()}`)
})
