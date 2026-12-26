import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { DrizzlePgJobProgressStore, createDrizzleJobStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineJobRetentionScenarios } from "../shared/jobRetention.js"

const SCHEMA = "df_job_retention"
// The tables are the shipped ones: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs } = createPgFrameworkSchema({ schema: SCHEMA })


describe("PostgreSQL job retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const columns = getTableColumns(jobs)
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["jobs"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineJobRetentionScenarios({
    label: "postgres",
    store: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: columns as never, executions: getTableColumns(execs) as never } }) as DrizzleJobStore,
    progress: new DrizzlePgJobProgressStore(pool, { schema: SCHEMA, jobsTable: "jobs", jobColumns: columns as never }),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.job_progress`) },
    age: async (id) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET completed_at = now() - interval '3 days' WHERE id = $1 AND completed_at IS NOT NULL`, [id]) },
    executionCount: async (id) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.job_executions WHERE job_id = $1`, [id])).rows[0].n),
    progressJobs: async () => (await pool.query(`SELECT job_id FROM ${SCHEMA}.job_progress ORDER BY job_id`)).rows.map((row: { job_id: string }) => row.job_id),
  })
})
