import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { DrizzlePgJobProgressStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import {
  defineConcurrentReporters, defineJobProgressDifferential, defineJobProgressRegressions, defineSequenceRace, type JobProgressStoreDifferentialDriver,
} from "../shared/jobProgressStoreDifferential.js"

const SCHEMA = "df_job_progress"
// The tables are the shipped ones (migrations applied to a schema of their own): progress writes fence on the live claim of a row of the jobs table.
const { jobs } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL job progress store differential", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 12 })
  const driver: JobProgressStoreDifferentialDriver = {
    label: "postgres",
    store: new DrizzlePgJobProgressStore(pool, { schema: SCHEMA, jobsTable: "jobs", jobColumns: getTableColumns(jobs) as never }),
    maxWorkers: 10,
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.job_progress, ${SCHEMA}.jobs CASCADE`) },
    claim: async (job, claim) => {
      await pool.query(
        `INSERT INTO ${SCHEMA}.jobs(id,job_type,job_version,scope,payload,status,run_at,idempotency_scope,fingerprint,lease_owner,claim_token,attempts,lease_expires_at) VALUES($1,'progress',1,'system','{}','running',now(),'system',$1,$2,$3,$4,clock_timestamp()+($5||' minutes')::interval)
         ON CONFLICT(id) DO UPDATE SET lease_owner=EXCLUDED.lease_owner,claim_token=EXCLUDED.claim_token,attempts=EXCLUDED.attempts,lease_expires_at=EXCLUDED.lease_expires_at`,
        [job, claim.worker, claim.token, claim.attempt, claim.live ? "60" : "-1"])
    },
    setLease: async (job, live) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET lease_expires_at=clock_timestamp()+($2||' minutes')::interval WHERE id=$1`, [job, live ? "60" : "-1"]) },
    dump: async () => (await pool.query(`SELECT job_id, attempt, sequence, percent, checkpoint FROM ${SCHEMA}.job_progress`)).rows.map((r) => ({
      jobId: r.job_id as string, attempt: r.attempt as number, sequence: Number(r.sequence), percent: r.percent === null ? null : Number(r.percent), checkpoint: r.checkpoint as Record<string, unknown> | null,
    })),
  }

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await applyShippedPgMigrations(pool, SCHEMA, ["jobs"])
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineJobProgressRegressions(driver)
  defineJobProgressDifferential(driver)
  defineConcurrentReporters(driver)
  defineSequenceRace(driver)
})
