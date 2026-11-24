import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "./database.js"
import { registerWorkflowSignalClosingTests, type ClosingReceipt, type SignalClosingHarness } from "../shared/workflowSignalClosing.js"

const toReceipts = (rows: Record<string, unknown>[]): ClosingReceipt[] => rows.map((row) => ({
  id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at != null,
  closedReason: row.closed_reason == null ? null : String(row.closed_reason), closed: row.closed_at != null,
}))

describe("PostgreSQL closed workflow signal receipts", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const harness: SignalClosingHarness = {
    store: new DrizzlePgWorkflowStore(pool, { schema: "framework_test" }),
    receipts: async (ids) => toReceipts((await pool.query("SELECT id,instance_id,name,seq,consumed_at,closed_at,closed_reason FROM framework_test.workflow_signals WHERE instance_id = ANY($1) ORDER BY seq", [ids as string[]])).rows),
    age: async (instanceId, signalId, field, ageMs) => {
      await pool.query(`UPDATE framework_test.workflow_signals SET ${field}_at = clock_timestamp() - ($3 * interval '1 millisecond') WHERE instance_id = $1 AND id = $2`, [instanceId, signalId, ageMs])
    },
  }
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())

  registerWorkflowSignalClosingTests(() => harness, `scpg${Date.now()}`)
})
