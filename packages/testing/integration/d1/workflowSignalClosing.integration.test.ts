import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { temporaryD1Fixture, type D1Fixture } from "./database.js"
import { registerWorkflowSignalClosingTests, type ClosingReceipt, type SignalClosingHarness } from "../shared/workflowSignalClosing.js"

describe("D1 closed workflow signal receipts", () => {
  let fixture: (D1Fixture & { cleanup(): Promise<void> }) | undefined
  let harness: SignalClosingHarness
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const db = fixture.db
    harness = {
      store: new DrizzleD1WorkflowStore(db as never),
      // D1 serializes writes, so more iterations only add Miniflare round trips (each store call is a synchronous worker-thread fetch).
      raceRuns: 20,
      receipts: async (ids) => {
        const rows = await db.prepare(`SELECT id,instance_id,name,seq,consumed_at_ms,closed_at_ms,closed_reason FROM framework_workflow_signals WHERE instance_id IN (${ids.map(() => "?").join(",")}) ORDER BY seq`).bind(...ids).all()
        return (rows.results as Record<string, unknown>[]).map((row): ClosingReceipt => ({
          id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at_ms != null,
          closedReason: row.closed_reason == null ? null : String(row.closed_reason), closed: row.closed_at_ms != null,
        }))
      },
      age: async (instanceId, signalId, field, ageMs) => {
        await db.prepare(`UPDATE framework_workflow_signals SET ${field}_at_ms = CAST(unixepoch('subsec')*1000 AS INTEGER) - ? WHERE instance_id = ? AND id = ?`).bind(ageMs, instanceId, signalId).run()
      },
    }
  })
  afterAll(async () => { await fixture?.close(); await fixture?.cleanup() })

  registerWorkflowSignalClosingTests(() => harness, `scd1${Date.now()}`)
})
