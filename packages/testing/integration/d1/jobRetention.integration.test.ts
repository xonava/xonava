import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import type { JobRetentionPort, JobStore } from "@xonava/core/execution"
import { DrizzleD1JobProgressStore, createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineJobRetentionScenarios } from "../shared/jobRetention.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs } = createD1FrameworkSchema()

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

describe("D1 job retention", () => {
  let fixture: D1Fixture
  let store: JobStore & JobRetentionPort
  beforeAll(async () => {
    fixture = await openShippedD1Database()
    store = createDrizzleJobStore(createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  defineJobRetentionScenarios({
    label: "d1",
    store: new Proxy({} as JobStore & JobRetentionPort, { get: (_target, property) => (...args: unknown[]) => ((store as never)[property as never] as (...a: unknown[]) => unknown).apply(store, args) }),
    // The progress store fences on the live claim of the shipped jobs table and prunes by its status.
    progress: new Proxy({} as DrizzleD1JobProgressStore, { get: (_target, property) => (...args: unknown[]) => ((new DrizzleD1JobProgressStore(fixture.db as never, { jobColumns: getTableColumns(jobs) as never }) as never)[property as never] as (...a: unknown[]) => unknown)(...args) }),
    progressJobs: async () => (((await fixture.db.prepare("SELECT job_id FROM job_progress ORDER BY job_id").all()).results ?? []) as { job_id: string }[]).map((row) => row.job_id),
    reset: async () => { await run("DELETE FROM job_progress"); await run("DELETE FROM job_executions"); await run("DELETE FROM jobs") },
    age: async (id) => { await run(`UPDATE jobs SET completed_at = ${NOW_MS} - 259200000 WHERE id = ? AND completed_at IS NOT NULL`, id) },
    executionCount: async (id) => Number(((await fixture.db.prepare("SELECT COUNT(*) AS n FROM job_executions WHERE job_id = ?").bind(id).first()) as { n: number }).n),
  })
})
