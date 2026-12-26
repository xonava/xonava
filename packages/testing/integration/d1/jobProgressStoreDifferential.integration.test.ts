import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1JobProgressStore } from "@xonava/adapters/drizzle-d1"
import { getTableColumns } from "drizzle-orm"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import {
  defineConcurrentReporters, defineJobProgressDifferential, defineJobProgressRegressions, defineSequenceRace, type JobProgressStoreDifferentialDriver,
} from "../shared/jobProgressStoreDifferential.js"

// The tables are the shipped ones (reference migrations applied to a fresh database): progress writes fence on the live claim of a row of the jobs table.
const { jobs } = createD1FrameworkSchema()

describe("D1 job progress store differential", () => {
  let fixture: D1Fixture
  const db = () => fixture.db
  const NOW_MS = "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const leaseMs = (live: boolean): number => (live ? 3_600_000 : -60_000)
  // The store is created lazily so the Miniflare database exists by the time a property runs.
  const store = () => new DrizzleD1JobProgressStore(db() as never, { jobColumns: getTableColumns(jobs) as never })
  const driver: JobProgressStoreDifferentialDriver = {
    label: "d1",
    store: { read: (jobId) => store().read(jobId), write: (fence, expected, progress) => store().write(fence, expected, progress) },
    lifecycleRuns: 50,
    concurrencyRuns: 50,
    light: true,
    maxWorkers: 4,
    reset: async () => { await db().prepare("DELETE FROM job_progress").run(); await db().prepare("DELETE FROM jobs").run() },
    claim: async (job, claim) => {
      await db().prepare(`INSERT INTO jobs(id,job_type,job_version,scope,payload,status,run_at,idempotency_scope,fingerprint,lease_owner,claim_token,attempts,lease_expires_at,created_at) VALUES(?,'progress',1,'system','{}','running',${NOW_MS},'system',?,?,?,?,${NOW_MS}+?,${NOW_MS})
        ON CONFLICT(id) DO UPDATE SET lease_owner=excluded.lease_owner,claim_token=excluded.claim_token,attempts=excluded.attempts,lease_expires_at=excluded.lease_expires_at,status='running'`)
        .bind(job, job, claim.worker, claim.token, claim.attempt, leaseMs(claim.live)).run()
    },
    setLease: async (job, live) => { await db().prepare(`UPDATE jobs SET lease_expires_at=${NOW_MS}+? WHERE id=?`).bind(leaseMs(live), job).run() },
    dump: async () => (((await db().prepare("SELECT job_id, attempt, sequence, percent, checkpoint FROM job_progress").all()).results ?? []) as Record<string, unknown>[]).map((r) => ({
      jobId: r.job_id as string, attempt: Number(r.attempt), sequence: Number(r.sequence), percent: r.percent === null ? null : Number(r.percent),
      checkpoint: r.checkpoint === null ? null : JSON.parse(r.checkpoint as string) as Record<string, unknown>,
    })),
  }

  beforeAll(async () => { fixture = await openShippedD1Database(["jobs"]) })
  afterAll(async () => { await fixture?.close() })

  defineJobProgressRegressions(driver)
  defineJobProgressDifferential(driver)
  defineConcurrentReporters(driver)
  defineSequenceRace(driver)
})
