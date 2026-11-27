import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleJobStore, createDrizzleScheduleStore, createPgSession, DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { runIoDeadlineContractTests } from "../../src/contracts/io-deadline.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"

// Own schema: other suites share this server.
const SCHEMA = "io_deadline"
const { jobs, jobExecutions: execs, schedules } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL I/O deadlines", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const session = createPgSession(drizzle(pool) as never)
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  runIoDeadlineContractTests("postgres", {
    jobStore: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }),
    scheduleStore: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }),
    workflowStore: new DrizzlePgWorkflowStore(pool, { schema: SCHEMA }),
  })
})
