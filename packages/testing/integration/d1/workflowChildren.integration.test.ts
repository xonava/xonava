import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { temporaryD1Fixture, type D1Fixture } from "./database.js"
import { registerWorkflowChildrenTests, type WorkflowChildrenHarness } from "../shared/workflowChildren.js"

describe("D1 child workflows", () => {
  let fixture: (D1Fixture & { cleanup(): Promise<void> }) | undefined
  let harness: WorkflowChildrenHarness
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const db = fixture.db
    const store = new DrizzleD1WorkflowStore(db as never)
    harness = {
      store,
      raceRuns: 12,
      rows: async (ids) => {
        const rows = await db.prepare(`SELECT id,parent_id,child_key,depth,settle_pending_at_ms FROM framework_workflows WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY depth, id`).bind(...ids).all()
        return (rows.results as Record<string, unknown>[]).map((row) => ({
          id: String(row.id), parentId: row.parent_id == null ? null : String(row.parent_id), childKey: row.child_key == null ? null : String(row.child_key), depth: Number(row.depth), settlePending: row.settle_pending_at_ms != null,
        }))
      },
      cleanup: async (prefix) => {
        await db.prepare("DELETE FROM framework_workflow_signals WHERE instance_id LIKE ?").bind(`%${prefix}%`).run()
        await db.prepare("DELETE FROM framework_workflows WHERE id LIKE ?").bind(`%${prefix}%`).run()
      },
      prune: (olderThanMs) => store.prune({ olderThanMs, limit: 1000 }),
      ageConsumed: async (instanceId, signalId, ageMs) => {
        await db.prepare("UPDATE framework_workflow_signals SET consumed_at_ms = CAST(unixepoch('subsec')*1000 AS INTEGER) - ? WHERE instance_id = ? AND id = ?").bind(ageMs, instanceId, signalId).run()
      },
    }
  })
  afterAll(async () => { await fixture?.close(); await fixture?.cleanup() })

  registerWorkflowChildrenTests(() => harness, `chd1${Date.now()}`)
})
