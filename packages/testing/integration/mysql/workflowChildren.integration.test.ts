import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { registerWorkflowChildrenTests, type WorkflowChildrenHarness } from "../shared/workflowChildren.js"

describe("MySQL child workflows", () => {
  let pool: Pool
  let harness: WorkflowChildrenHarness
  beforeAll(async () => {
    pool = (await openMySqlFixture()).pool
    const store = new DrizzleMySqlWorkflowStore(pool)
    harness = {
      store,
      rows: async (ids) => (await pool.query<RowDataPacket[]>("SELECT id,parent_id,child_key,depth,settle_pending_at FROM workflows WHERE id IN (?) ORDER BY depth, id", [ids]))[0].map((row) => ({
        id: String(row.id), parentId: row.parent_id == null ? null : String(row.parent_id), childKey: row.child_key == null ? null : String(row.child_key), depth: Number(row.depth), settlePending: row.settle_pending_at != null,
      })),
      cleanup: async (prefix) => {
        await pool.query("DELETE FROM workflow_signals WHERE instance_id LIKE ?", [`%${prefix}%`])
        await pool.query("DELETE FROM workflows WHERE id LIKE ?", [`%${prefix}%`])
      },
      prune: (olderThanMs) => store.prune({ olderThanMs, limit: 1000 }),
      ageConsumed: async (instanceId, signalId, ageMs) => {
        await pool.query("UPDATE workflow_signals SET consumed_at = TIMESTAMPADD(MICROSECOND, -? * 1000, UTC_TIMESTAMP(3)) WHERE instance_id = ? AND id = ?", [ageMs, instanceId, signalId])
      },
    }
  })
  afterAll(() => pool.end())

  registerWorkflowChildrenTests(() => harness, `chmy${Date.now()}`)
})
