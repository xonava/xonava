import { describe } from "vitest"
import { ManualClock, MemoryWorkflowStore } from "../../core/src/__tests__/differential/workflowFixtures"
import { registerWorkflowChildrenTests, type WorkflowChildrenHarness } from "../integration/shared/workflowChildren"

/**
 * The child workflow contract against core's reference store: the very scenarios the PostgreSQL, MySQL and D1 integration suites run
 * (integration/shared/workflowChildren.ts), so the reference and the SQL stores are held to the same behaviour. The reference keeps no
 * signal retention, so the prune scenario is skipped here.
 */
describe("child workflows against the in-memory reference store", () => {
  const clock = new ManualClock()
  const store = new MemoryWorkflowStore(clock)
  const harness: WorkflowChildrenHarness = {
    store,
    rows: async (ids) => ids.flatMap((id) => {
      const row = store.rows.get(id)
      return row ? [{ id, parentId: row.parentId ?? null, childKey: row.childKey ?? null, depth: row.depth ?? 0, settlePending: store.unsettled.has(id) }] : []
    }),
    ageConsumed: async () => undefined,
  }
  registerWorkflowChildrenTests(() => harness, "chmem")
})
