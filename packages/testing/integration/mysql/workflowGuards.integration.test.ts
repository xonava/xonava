import { describe, it } from "vitest"
import { DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture, useOnlyMySqlDomains } from "./database.js"
import { assertWorkflowStoreGuards } from "../shared/workflowStoreGuards.js"

useOnlyMySqlDomains(["workflows"])

describe("MySQL workflow store guards", () => {
  it("keeps compensation on cancel and backoff on repeated signals", async () => {
    const { pool } = await openMySqlFixture()
    try {
      await assertWorkflowStoreGuards(new DrizzleMySqlWorkflowStore(pool), `wf-guards-mysql-${Date.now()}`)
    } finally {
      await pool.end()
    }
  })
})
