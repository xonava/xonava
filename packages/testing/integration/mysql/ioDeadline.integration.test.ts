import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { runIoDeadlineContractTests } from "../../src/contracts/io-deadline.js"
import { openMySqlFixture } from "./database.js"

describe("MySQL I/O deadlines", () => {
  let pool: Pool
  beforeAll(async () => { pool = (await openMySqlFixture()).pool as unknown as Pool })
  afterAll(async () => { await pool?.end() })

  // The stores are built over the pool lazily, once the fixture database exists.
  const lazy = <T extends object>(create: () => T): T => { let store: T | undefined; return new Proxy({} as T, { get: (_target, property) => { const value = ((store ??= create()) as Record<string | symbol, unknown>)[property]; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(store) : value } }) }
  runIoDeadlineContractTests("mysql", {
    jobStore: lazy(() => new DrizzleMySqlJobStore(pool)),
    scheduleStore: lazy(() => new DrizzleMySqlScheduleStore(pool)),
    workflowStore: lazy(() => new DrizzleMySqlWorkflowStore(pool)),
  })
})
