import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleScheduleStore, DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { runIoDeadlineContractTests } from "../../src/contracts/io-deadline.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const { jobs, jobExecutions: execs, schedules } = createD1FrameworkSchema()

describe("D1 I/O deadlines", () => {
  let fixture: D1Fixture
  beforeAll(async () => { fixture = await openShippedD1Database() })
  afterAll(async () => { await fixture?.close() })

  // The stores are built once the Miniflare database exists.
  const lazy = <T extends object>(create: () => T): T => { let store: T | undefined; return new Proxy({} as T, { get: (_target, property) => { const value = ((store ??= create()) as Record<string | symbol, unknown>)[property]; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(store) : value } }) }
  const session = () => createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository
  runIoDeadlineContractTests("d1", {
    jobStore: lazy(() => createDrizzleJobStore(session(), { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })),
    scheduleStore: lazy(() => createDrizzleScheduleStore(session(), { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })),
    workflowStore: lazy(() => new DrizzleD1WorkflowStore(fixture.db as never)),
  })
})
