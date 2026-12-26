import { describe, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database } from "./database.js"
import { assertQueueStatsCountsDueRetries } from "../shared/queueStats.js"

const { jobs, jobExecutions } = createD1FrameworkSchema()

describe("D1 job queue statistics", () => {
  it("counts due retries, keeps tenant reach and stops at the limit", async () => {
    const fixture = await openShippedD1Database(["jobs", "events"])
    try {
      const session = createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository
      await assertQueueStatsCountsDueRetries(createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: jobExecutions, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(jobExecutions) as never } }), "stats-d1")
    } finally {
      await fixture.close()
    }
  })
})
