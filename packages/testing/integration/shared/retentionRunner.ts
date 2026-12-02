import { expect, it } from "vitest"
import {
  auditRetentionPrune, createJobRegistry, createRetentionRunner, dispatchDueJobs, jobRetentionPrune, materializeDueSchedules,
  type JobExecutionScope, type JobRequester, type JobRetentionPort, type JobStore, type RetentionPrune, type ScheduleStore, type StoredJob,
} from "@xonava/core/execution"
import type { AuditRetentionPort } from "@xonava/core/events"
import { scheduleAuthorityFor } from "./executionAuthority.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const SYSTEM: JobRequester = { scope: "system" }
const SCOPE: JobExecutionScope = { kind: "system", systemKey: "framework" }

export interface RetentionRunnerDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  readonly jobStore: JobStore & JobRetentionPort
  readonly scheduleStore: ScheduleStore
  readonly audit: AuditRetentionPort
  reset(): Promise<void>
  /** Rewrites a job's completedAt (when set) three days into the DATABASE's past. */
  ageJob(jobId: string): Promise<void>
  /** Inserts an audit row whose createdAt is `ageMs` before the DATABASE's now. */
  insertAudit(id: string, ageMs: number): Promise<void>
  auditIds(): Promise<string[]>
  /** Inserts a system-scope schedule, due now, that fires every hour and fires once for a missed occurrence. */
  insertSchedule(row: { id: string; jobType: string; payload: Record<string, unknown>; authority: string }): Promise<void>
  readSchedule(id: string): Promise<{ lastStatus: string | null }>
}

/** The retention runner as a framework schedule on a real database: exact deletion, one run across workers, failure isolation. */
export function defineRetentionRunnerScenarios(driver: RetentionRunnerDriver): void {
  const { jobStore } = driver
  let counter = 0
  const enqueue = (): Promise<StoredJob> => jobStore.enqueue({ requester: SYSTEM, job: { executionScope: SCOPE, jobType: "retention.work", jobVersion: 1, payload: { n: ++counter }, runAt: new Date(0), maxAttempts: 3 } })
  const succeeded = async (): Promise<StoredJob> => {
    const queued = await enqueue()
    const claimed = (await jobStore.claimDue({ limit: 10, workerId: "seed", leaseDurationMs: HOUR, requester: SYSTEM, now: new Date() })).find((job) => job.id === queued.id)
    if (!claimed) throw new Error("seed job was not claimed")
    const started = await jobStore.start!({ jobId: claimed.id, workerId: "seed", claimToken: claimed.claimToken! })
    if (!started.applied || !started.job) throw new Error("seed job did not start")
    await jobStore.markSucceeded({ jobId: claimed.id, workerId: "seed", claimToken: claimed.claimToken!, attempt: started.job.currentAttempt })
    return started.job
  }
  const status = async (job: StoredJob): Promise<string | null> => (await jobStore.getById({ id: job.id, requester: SYSTEM }))?.status ?? null
  const materialize = (workerId: string) => materializeDueSchedules({ scheduleStore: driver.scheduleStore, jobStore, workerId, limit: 10 })
  const dispatch = (registry: ReturnType<typeof createJobRegistry>, workerId: string) => dispatchDueJobs({ store: jobStore, registry, workerId, leaseDurationMs: 30_000, claimLimit: 10, requester: SYSTEM })

  async function seed(): Promise<{ oldJobs: StoredJob[]; freshJob: StoredJob }> {
    await driver.reset()
    const oldJobs = [await succeeded(), await succeeded(), await succeeded()]
    const freshJob = await succeeded()
    for (const job of oldJobs) await driver.ageJob(job.id)
    for (let index = 0; index < 25; index++) await driver.insertAudit(`old-${String(index).padStart(2, "0")}`, 3 * HOUR)
    await driver.insertAudit("fresh-1", 5 * 60_000)
    await driver.insertAudit("fresh-2", 0)
    return { oldJobs, freshJob }
  }

  const prunes = (extra: readonly RetentionPrune[] = []): RetentionPrune[] => [
    jobRetentionPrune(jobStore, { completedTtlMs: DAY, limit: 2 }),
    auditRetentionPrune(driver.audit, { olderThanMs: HOUR, limit: 10 }),
    ...extra,
  ]

  it(`a scheduled retention run deletes exactly the expired rows of every prune, once, across two workers (${driver.label})`, async () => {
    const { oldJobs, freshJob } = await seed()
    const runner = createRetentionRunner({ prunes: prunes(), maxBatchesPerPrune: 20 })
    const registry = createJobRegistry()
    registry.register(runner.definition)
    await driver.insertSchedule({ id: `${driver.label}-retention`, jobType: runner.jobType, payload: {}, authority: scheduleAuthorityFor(SCOPE) })

    // Two workers materialize at once: the schedule lease admits one, so exactly one run is enqueued.
    const enqueued = await Promise.all([materialize("w1"), materialize("w2")])
    expect(enqueued.reduce((sum, result) => sum + result.jobsEnqueued, 0)).toBe(1)
    expect(enqueued.flatMap((result) => result.errors)).toEqual([])
    // Two workers dispatch at once: the job claim admits one, so exactly one worker runs the prunes.
    const dispatched = await Promise.all([dispatch(registry, "w1"), dispatch(registry, "w2")])
    expect(dispatched.reduce((sum, result) => sum + result.claimed, 0)).toBe(1)
    expect(dispatched.reduce((sum, result) => sum + result.succeeded, 0)).toBe(1)

    expect(await driver.auditIds()).toEqual(["fresh-1", "fresh-2"])
    expect(await Promise.all(oldJobs.map(status))).toEqual([null, null, null])
    expect(await status(freshJob)).toBe("succeeded")
    expect((await driver.readSchedule(`${driver.label}-retention`)).lastStatus).toBe("fired")

    // The occurrence is spent: another tick of both workers enqueues and runs nothing.
    const later = await Promise.all([materialize("w1"), materialize("w2")])
    expect(later.reduce((sum, result) => sum + result.jobsEnqueued, 0)).toBe(0)
    const idle = await Promise.all([dispatch(registry, "w1"), dispatch(registry, "w2")])
    expect(idle.reduce((sum, result) => sum + result.claimed, 0)).toBe(0)
    expect(await driver.auditIds()).toEqual(["fresh-1", "fresh-2"])
  })

  it(`the report reflects the batches the run needed and the run stays within its batch budget (${driver.label})`, async () => {
    await seed()
    const bounded = createRetentionRunner({ prunes: prunes(), maxBatchesPerPrune: 2 })
    // 3 old jobs at limit 2: 2 then 1 (drained). 25 old audit rows at limit 10: budget of 2 batches leaves 5.
    const first = await bounded.run()
    expect(first).toMatchObject({ ok: true, complete: false, deleted: 3 + 20 })
    expect(first.prunes.map((entry) => [entry.name, entry.deleted, entry.batches, entry.stoppedBy, entry.moreRemaining])).toEqual([
      ["jobs", 3, 2, "drained", false], ["audit", 20, 2, "batches", true],
    ])
    expect(await driver.auditIds()).toHaveLength(5 + 2)
    const second = await bounded.run()
    expect(second).toMatchObject({ ok: true, complete: true, deleted: 5 })
    expect(await driver.auditIds()).toEqual(["fresh-1", "fresh-2"])
  })

  it(`a failing prune fails the scheduled run but the other prunes still delete (${driver.label})`, async () => {
    const { oldJobs } = await seed()
    const failing: RetentionPrune = { name: "broken", limit: 1, run: async () => { throw new Error("backend unavailable") } }
    const runner = createRetentionRunner({ prunes: [failing, ...prunes()], jobType: "retention.failing" })
    const registry = createJobRegistry()
    registry.register(runner.definition)
    await driver.insertSchedule({ id: `${driver.label}-failing`, jobType: runner.jobType, payload: {}, authority: scheduleAuthorityFor(SCOPE) })
    expect((await materialize("w1")).jobsEnqueued).toBe(1)
    expect(await dispatch(registry, "w1")).toMatchObject({ claimed: 1, succeeded: 0, deadLettered: 1 })
    expect(await driver.auditIds()).toEqual(["fresh-1", "fresh-2"])
    expect(await Promise.all(oldJobs.map(status))).toEqual([null, null, null])
  })

  it(`a schedule payload can select one prune and rejects an unknown one (${driver.label})`, async () => {
    const { oldJobs } = await seed()
    const runner = createRetentionRunner({ prunes: prunes(), jobType: "retention.only" })
    const registry = createJobRegistry()
    registry.register(runner.definition)
    await driver.insertSchedule({ id: `${driver.label}-only`, jobType: runner.jobType, payload: { only: ["audit"] }, authority: scheduleAuthorityFor(SCOPE) })
    await materialize("w1")
    expect(await dispatch(registry, "w1")).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(await driver.auditIds()).toEqual(["fresh-1", "fresh-2"])
    expect(await Promise.all(oldJobs.map(status))).toEqual(["succeeded", "succeeded", "succeeded"])

    await driver.insertSchedule({ id: `${driver.label}-unknown`, jobType: runner.jobType, payload: { only: ["nope"] }, authority: scheduleAuthorityFor(SCOPE) })
    await materialize("w1").catch(() => undefined)
    const result = await dispatch(registry, "w1")
    expect(result.succeeded).toBe(0)
    expect(await Promise.all(oldJobs.map(status))).toEqual(["succeeded", "succeeded", "succeeded"])
  })
}
