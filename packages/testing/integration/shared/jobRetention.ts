import { expect, it } from "vitest"
import type { JobExecutionScope, JobProgressPort, JobProgressRetentionPort, JobRetentionPort, JobStore, StoredJob } from "@xonava/core/execution"
import { requesterOf } from "./jobStoreDifferentialModel.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const SYSTEM = requesterOf("sys")
const SCOPE: JobExecutionScope = { kind: "system", systemKey: "framework" }

export interface JobRetentionDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  readonly store: JobStore & JobRetentionPort
  /** Absent where the progress store cannot prune (D1 fences progress with a lease table that has no job status). */
  readonly progress?: JobProgressPort & JobProgressRetentionPort
  reset(): Promise<void>
  /** Rewrites a job's completedAt (when set) three days into the DATABASE's past. */
  age(jobId: string): Promise<void>
  /** Number of execution-history rows stored for a job. */
  executionCount(jobId: string): Promise<number>
  /** Job ids that have a progress row, sorted. Required with `progress`. */
  progressJobs?(): Promise<string[]>
}

/** Job and job-progress retention on a real database: which jobs go, with their history, and what pruning means after. */
export function defineJobRetentionScenarios(driver: JobRetentionDriver): void {
  const { store } = driver
  let counter = 0
  const enqueue = (key?: string): Promise<StoredJob> => store.enqueue({
    requester: SYSTEM,
    job: { executionScope: SCOPE, jobType: "retention", jobVersion: 1, payload: { n: ++counter }, runAt: new Date(0), ...(key ? { idempotencyKey: key } : {}), maxAttempts: 3 },
  })
  const claim = async (job: StoredJob): Promise<StoredJob> => {
    const claimed = await store.claimDue({ limit: 10, workerId: "w1", leaseDurationMs: HOUR, requester: SYSTEM, now: new Date() })
    const found = claimed.find((candidate) => candidate.id === job.id)
    if (!found) throw new Error(`job ${job.id} was not claimed`)
    // A claim only reserves; the attempt counts at start, which a worker performs before it runs the job.
    const started = await store.start!({ jobId: found.id, workerId: "w1", claimToken: found.claimToken! })
    if (!started.applied || !started.job) throw new Error(`job ${job.id} did not start`)
    return started.job
  }
  const succeeded = async (key?: string) => {
    const job = await claim(await enqueue(key))
    await store.markSucceeded({ jobId: job.id, workerId: "w1", claimToken: job.claimToken!, attempt: job.currentAttempt })
    return job
  }
  const ids = async (jobs: readonly StoredJob[]) => (await Promise.all(jobs.map((job) => store.getById({ id: job.id, requester: SYSTEM })))).map((job) => job?.status ?? null)

  it(`job prune deletes aged terminal jobs with their history and keeps every other job (${driver.label})`, async () => {
    await driver.reset()
    const done = await succeeded()
    const failedRun = await claim(await enqueue())
    await store.markFailed({ jobId: failedRun.id, workerId: "w1", claimToken: failedRun.claimToken!, attempt: failedRun.currentAttempt, error: "boom", status: "dead_letter" })
    const cancelled = await enqueue()
    await store.cancel({ jobId: cancelled.id, requester: SYSTEM })
    const fresh = await succeeded()
    const running = await claim(await enqueue())
    const pending = await enqueue()
    for (const job of [done, failedRun, cancelled, running, pending]) await driver.age(job.id)
    // The store writes execution history, so the prune below has rows to remove.
    expect(await driver.executionCount(done.id)).toBeGreaterThan(0)

    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 3 })
    expect(await ids([done, failedRun, cancelled, fresh, running, pending])).toEqual([null, null, null, "succeeded", "running", "pending"])
    for (const job of [done, failedRun, cancelled]) expect(await driver.executionCount(job.id)).toBe(0)
    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 0 })
  })

  it(`a pruned job no longer deduplicates its idempotency key (${driver.label})`, async () => {
    await driver.reset()
    const first = await succeeded("once")
    expect((await store.getByIdempotencyKey({ key: "once", requester: SYSTEM }))?.id).toBe(first.id)
    await driver.age(first.id)
    await store.prune({ completedTtlMs: DAY })
    expect(await store.getByIdempotencyKey({ key: "once", requester: SYSTEM })).toBeNull()
    const again = await enqueue("once")
    expect(again.id).not.toBe(first.id)
    expect(again.status).toBe("pending")
  })

  it(`job prune deletes at most limit jobs per call (${driver.label})`, async () => {
    await driver.reset()
    const jobs = []
    for (let index = 0; index < 5; index++) jobs.push(await succeeded())
    for (const job of jobs) await driver.age(job.id)
    expect(await store.prune({ completedTtlMs: DAY, limit: 2 })).toEqual({ deleted: 2 })
    expect(await store.prune({ completedTtlMs: DAY, limit: 2 })).toEqual({ deleted: 2 })
    expect(await store.prune({ completedTtlMs: DAY, limit: 2 })).toEqual({ deleted: 1 })
    expect((await ids(jobs)).every((status) => status === null)).toBe(true)
  })

  it(`overlapping job prunes delete each job once (${driver.label})`, async () => {
    await driver.reset()
    const jobs = []
    for (let index = 0; index < 12; index++) jobs.push(await succeeded())
    for (const job of jobs) await driver.age(job.id)
    const results = await Promise.all(Array.from({ length: 3 }, () => store.prune({ completedTtlMs: DAY, limit: 3 })))
    const deleted = results.reduce((sum, result) => sum + result.deleted, 0)
    const left = (await ids(jobs)).filter((status) => status !== null).length
    expect(deleted + left).toBe(12)
  })

  it(`job prune refuses a retention under one day or an invalid limit (${driver.label})`, async () => {
    await driver.reset()
    const job = await succeeded()
    await driver.age(job.id)
    for (const request of [{ completedTtlMs: DAY - 1 }, { completedTtlMs: DAY, limit: 0 }, { completedTtlMs: DAY, limit: 10_001 }]) {
      await expect(store.prune(request), JSON.stringify(request)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    }
    expect(await ids([job])).toEqual(["succeeded"])
  })

  const progress = driver.progress
  const progressJobs = driver.progressJobs
  if (!progress || !progressJobs) return
  it(`progress prune deletes rows of terminal or missing jobs and keeps rows of runnable jobs (${driver.label})`, async () => {
    await driver.reset()
    const running = await claim(await enqueue())
    const fence = (job: StoredJob) => ({ jobId: job.id, workerId: "w1", claimToken: job.claimToken!, attempt: job.currentAttempt })
    await progress.write(fence(running), 0, { percent: 10 })
    const finishing = await claim(await enqueue())
    await progress.write(fence(finishing), 0, { percent: 90 })
    await store.markSucceeded({ jobId: finishing.id, workerId: "w1", claimToken: finishing.claimToken!, attempt: finishing.currentAttempt })
    const pruned = await claim(await enqueue())
    await progress.write(fence(pruned), 0, { percent: 50 })
    await store.markSucceeded({ jobId: pruned.id, workerId: "w1", claimToken: pruned.claimToken!, attempt: pruned.currentAttempt })
    await driver.age(pruned.id)
    await store.prune({ completedTtlMs: DAY })
    expect(await progressJobs()).toEqual([finishing.id, pruned.id, running.id].sort())
    expect(await progress.prune({ limit: 1 })).toEqual({ deleted: 1 })
    expect(await progress.prune()).toEqual({ deleted: 1 })
    expect(await progress.prune()).toEqual({ deleted: 0 })
    expect(await progressJobs()).toEqual([running.id])
    await expect(progress.prune({ limit: 0 })).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
  })
}
