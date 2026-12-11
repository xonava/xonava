import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "./database.js"
import { registerWorkflowChildrenTests, type WorkflowChildrenHarness } from "../shared/workflowChildren.js"

describe("PostgreSQL child workflows", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const store = new DrizzlePgWorkflowStore(pool, { schema: "framework_test" })
  const harness: WorkflowChildrenHarness = {
    store,
    rows: async (ids) => (await pool.query("SELECT id,parent_id,child_key,depth,settle_pending_at FROM framework_test.workflows WHERE id = ANY($1) ORDER BY depth, id", [ids as string[]])).rows.map((row) => ({
      id: String(row.id), parentId: row.parent_id == null ? null : String(row.parent_id), childKey: row.child_key == null ? null : String(row.child_key), depth: Number(row.depth), settlePending: row.settle_pending_at != null,
    })),
    cleanup: async (prefix) => {
      await pool.query("DELETE FROM framework_test.workflow_signals WHERE instance_id LIKE $1", [`%${prefix}%`])
      await pool.query("DELETE FROM framework_test.workflows WHERE id LIKE $1", [`%${prefix}%`])
    },
    prune: (olderThanMs) => store.prune({ olderThanMs, limit: 1000 }),
    ageConsumed: async (instanceId, signalId, ageMs) => {
      await pool.query("UPDATE framework_test.workflow_signals SET consumed_at = clock_timestamp() - ($3 * interval '1 millisecond') WHERE instance_id = $1 AND id = $2", [instanceId, signalId, ageMs])
    },
  }
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())

  registerWorkflowChildrenTests(() => harness, `chpg${Date.now()}`)
})
