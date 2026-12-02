import { describe, expect, it, vi } from "vitest"
import { scheduleFence } from "./fenceFixtures"
import { dispatchDueJobs } from "../dispatcher"
import { createJobRegistry } from "../jobRegistry"
import { createRetentionRunner } from "../retentionRunner"
import { materializeDueSchedules, type ScheduleRenewalClock } from "../scheduleDispatcher"
import type { FencedScheduleClaim, ScheduleStore } from "../scheduleStore"
import type { JobStore, StoredJob } from "../types"
import { withTestAuthority } from "./authorityFixtures"

const T0 = new Date("2030-01-01T00:00:00.000Z")
const requester = { scope: "system" as const }

const reservedJob = (): StoredJob => withTestAuthority({
  id: "job-1", jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: { kind: "system", systemKey: "framework" }, payload: "{}",
  status: "running", priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: 3, runAt: T0, nextAttemptAt: T0, leaseOwner: "worker", leaseExpiresAt: new Date(T0.getTime() + 60_000), claimToken: "token-1",
  idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: T0, startedAt: null, completedAt: null, reserved: true,
})

function spyJobStore(claim: (args: unknown) => StoredJob[] = () => []) {
  const store = {
    capabilities: { reserveStart: true as const, atomicTerminalHistory: false },
    enqueue: vi.fn(), getById: vi.fn(), getByCorrelationId: vi.fn(), getLatestPriorScheduleExecution: vi.fn(), getByIdempotencyKey: vi.fn(),
    claimDue: vi.fn(async (args: unknown) => claim(args)),
    start: vi.fn(async () => ({ applied: false as const, reason: "fenced-out" as const })),
    renewLease: vi.fn(async () => true),
    markSucceeded: vi.fn(), markRetrying: vi.fn(), markFailed: vi.fn(), release: vi.fn(), cancel: vi.fn(), findPending: vi.fn(),
    countWithoutAuthority: vi.fn(async () => 0),
  }
  return store as typeof store & JobStore
}

const aborted = (): AbortSignal => { const controller = new AbortController(); controller.abort(); return controller.signal }
const config = (store: JobStore, signal?: AbortSignal) => ({ store, registry: createJobRegistry(), workerId: "worker", leaseDurationMs: 30_000, claimLimit: 5, requester, ...(signal !== undefined ? { signal } : {}) })

describe("job dispatcher stop signal", () => {
  it("makes no store call and claims nothing when the stop signal is already aborted", async () => {
    const store = spyJobStore(() => [reservedJob()])
    await expect(dispatchDueJobs(config(store, aborted()))).resolves.toMatchObject({ claimed: 0, succeeded: 0 })
    for (const call of Object.values(store)) if (typeof call === "function" && "mock" in call) expect(call).not.toHaveBeenCalled()
  })

  it("makes no store call after the stop signal fires between claim and start: the reservation is left to its lease", async () => {
    const controller = new AbortController()
    const store = spyJobStore(() => { controller.abort(); return [reservedJob()] })
    const result = await dispatchDueJobs(config(store, controller.signal))
    expect(result).toMatchObject({ claimed: 1, leaseLost: 1, succeeded: 0 })
    expect(store.claimDue).toHaveBeenCalledTimes(1)
    expect(store.countWithoutAuthority).not.toHaveBeenCalled()
    expect(store.renewLease).not.toHaveBeenCalled()
    expect(store.start).not.toHaveBeenCalled()
    expect(store.markFailed).not.toHaveBeenCalled()
    expect(store.release).not.toHaveBeenCalled()
    expect(result.errors[0]?.action).toBe("lease_lost")
  })

  it("passes the stop signal to the store's claim", async () => {
    const controller = new AbortController()
    const store = spyJobStore()
    await dispatchDueJobs(config(store, controller.signal))
    expect(store.claimDue).toHaveBeenCalledWith(expect.objectContaining({ io: { signal: controller.signal } }))
    expect(store.countWithoutAuthority).toHaveBeenCalledWith(expect.objectContaining({ io: { signal: controller.signal } }))
  })

  it("is unchanged without a stop signal: no io reaches the store", async () => {
    const store = spyJobStore()
    await dispatchDueJobs(config(store))
    expect(store.claimDue.mock.calls[0]![0]).not.toHaveProperty("io")
  })
})

const scheduleClaim = (): FencedScheduleClaim => ({
  scheduleId: "schedule-1", scope: "platform", executionScope: { kind: "platform", platformKey: "default" }, jobType: "test.job", jobVersion: 1, tenantId: null, payload: "{}",
  cronExpression: "0 * * * *", timezone: "UTC", overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: new Date("2026-08-01T10:00:00Z"),
  lastRunAt: null, lastStatus: null, consecutiveFailures: 0, fence: scheduleFence("schedule-1", "worker-1", "claim-1"),
})
const manualClock: ScheduleRenewalClock = { now: () => T0, setTimeout: () => 1, clearTimeout: () => undefined }

function scheduleHarness(claims: () => FencedScheduleClaim[]) {
  const scheduleStore = {
    claimDueSchedules: vi.fn(async () => claims()), advanceSchedule: vi.fn(async () => true), releaseSchedule: vi.fn(async () => true), renewScheduleLease: vi.fn(async () => true),
  }
  const jobStore = spyJobStore()
  jobStore.getLatestPriorScheduleExecution.mockResolvedValue(null)
  jobStore.getByIdempotencyKey.mockResolvedValue(null)
  jobStore.enqueue.mockImplementation(async () => ({ ...reservedJob(), status: "pending" }))
  return { scheduleStore: scheduleStore as typeof scheduleStore & ScheduleStore, jobStore }
}

describe("schedule dispatcher stop signal", () => {
  it("makes no store call and claims nothing when the stop signal is already aborted", async () => {
    const { scheduleStore, jobStore } = scheduleHarness(() => [scheduleClaim()])
    const result = await materializeDueSchedules({ scheduleStore, jobStore, workerId: "w", now: T0, renewalClock: manualClock, signal: aborted() })
    expect(result).toEqual({ schedulesProcessed: 0, jobsEnqueued: 0, errors: [] })
    for (const call of [...Object.values(scheduleStore), ...Object.values(jobStore)]) if (typeof call === "function" && "mock" in call) expect(call).not.toHaveBeenCalled()
  })

  it("makes no further store call once the stop signal fires mid-batch, and does not charge the schedule a failure", async () => {
    const controller = new AbortController()
    const { scheduleStore, jobStore } = scheduleHarness(() => { controller.abort(); return [scheduleClaim()] })
    const result = await materializeDueSchedules({ scheduleStore, jobStore, workerId: "w", now: T0, renewalClock: manualClock, signal: controller.signal })
    expect(result.schedulesProcessed).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(scheduleStore.claimDueSchedules).toHaveBeenCalledTimes(1)
    expect(scheduleStore.advanceSchedule).not.toHaveBeenCalled()
    expect(jobStore.getLatestPriorScheduleExecution).not.toHaveBeenCalled()
    expect(jobStore.enqueue).not.toHaveBeenCalled()
  })

  it("passes the stop signal on the claim", async () => {
    const controller = new AbortController()
    const { scheduleStore, jobStore } = scheduleHarness(() => [])
    await materializeDueSchedules({ scheduleStore, jobStore, workerId: "w", now: T0, renewalClock: manualClock, signal: controller.signal })
    expect(scheduleStore.claimDueSchedules).toHaveBeenCalledWith(expect.objectContaining({ io: { signal: controller.signal } }))
  })
})

describe("retention runner stop signal", () => {
  it("hands each prune the run's signal as io and runs no prune once it has aborted", async () => {
    const controller = new AbortController()
    const run = vi.fn(async (_limit: number, _io?: unknown) => { controller.abort(); return { deleted: 5 } })
    const runner = createRetentionRunner({ prunes: [{ name: "jobs", limit: 5, run }] })
    const report = await runner.run({ signal: controller.signal })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(5, { signal: controller.signal })
    expect(report.prunes[0]).toMatchObject({ stoppedBy: "aborted", batches: 1 })
    const second = await runner.run({ signal: controller.signal })
    expect(run).toHaveBeenCalledTimes(1)
    expect(second.prunes[0]).toMatchObject({ stoppedBy: "aborted", batches: 0 })
  })

  it("passes no io when the run has no signal", async () => {
    const run = vi.fn(async (_limit: number, ..._io: unknown[]) => ({ deleted: 0 }))
    await createRetentionRunner({ prunes: [{ name: "jobs", limit: 5, run }] }).run()
    expect(run.mock.calls[0]).toEqual([5])
  })
})
