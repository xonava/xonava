import pg from "pg"
import { afterAll, beforeAll, describe, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleJobStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { assertQueueStatsCountsDueRetries } from "../shared/queueStats.js"

const SCHEMA = "queue_stats"
const { jobs, jobExecutions } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL job queue statistics", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["jobs", "events"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  it("counts due retries, keeps tenant reach and stops at the limit", async () => {
    const store = createDrizzleJobStore(createPgSession(drizzle(pool) as never), { jobsTable: jobs, executionsTable: jobExecutions, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(jobExecutions) as never } })
    await assertQueueStatsCountsDueRetries(store, "stats-pg")
  })
})
