import { describe, expect, it, vi } from "vitest"
import { scheduleFence } from "./fenceFixtures"
import { materializeDueSchedules, scheduleFailureBackoffDelayMs, validateScheduleFailureBackoff } from "../scheduleDispatcher"
import { ConfigurationError } from "../../domain"
import { MAX_SCHEDULE_FAILURE_COUNT, type JobStore, type StoredJob } from "../types"
import type { FencedScheduleClaim, ScheduleStore } from "../scheduleStore"
import { reserveStartFixture } from "./jobStoreStartFixture"

const now = new Date("2026-08-01T10:30:00Z")

function claim(overrides: Partial<FencedScheduleClaim> = {}): FencedScheduleClaim {
  return { scheduleId: "s1", scope: "platform", executionScope: { kind: "platform", platformKey: "default" }, jobType: "test.job", jobVersion: 1, tenantId: null, payload: "{}", cronExpression: "*/5 * * * *", timezone: "UTC", overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: new Date("2026-08-01T10:00:00Z"), lastRunAt: null, lastStatus: null, consecutiveFailures: 0, fence: scheduleFence("s1", "worker-1", "claim-1"), ...overrides }
}

function stores(claims: FencedScheduleClaim[]) {
  const byKey = new Map<string, StoredJob>()
  const advanceSchedule = vi.fn<ScheduleStore["advanceSchedule"]>(async () => true)
  const scheduleStore: ScheduleStore = { claimDueSchedules: vi.fn(async () => claims), advanceSchedule, releaseSchedule: vi.fn(async () => true), renewScheduleLease: vi.fn(async () => true) }
  const enqueue = vi.fn<JobStore["enqueue"]>(async ({ job }) => {
    const stored = { id: `job-${byKey.size + 1}`, jobType: job.jobType, jobVersion: job.jobVersion, tenantId: null, executionScope: job.executionScope, scope: "platform", payload: "{}", status: "pending", priority: 0, attemptsCompleted: 0, currentAttempt: 0, runAt: job.runAt ?? now, nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null, claimToken: null, fence: null, idempotencyKey: job.idempotencyKey ?? null, fingerprint: "fp", correlationId: job.correlationId ?? null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: now, startedAt: null, completedAt: null } satisfies StoredJob
    byKey.set(job.idempotencyKey!, stored)
    return stored
  })
  const jobStore: JobStore = {
    enqueue, getById: vi.fn(), getByCorrelationId: vi.fn(async () => []), getLatestPriorScheduleExecution: vi.fn(async () => null),
    getByIdempotencyKey: vi.fn(async ({ key }) => byKey.get(key) ?? null), claimDue: vi.fn(), renewLease: vi.fn(), markSucceeded: vi.fn(), markRetrying: vi.fn(), markFailed: vi.fn(), cancel: vi.fn(), findPending: vi.fn(), ...reserveStartFixture(),
  }
  return { scheduleStore, jobStore, advanceSchedule, enqueue, byKey }
}

describe("misfire skip within its window", () => {
  it("fires at most one run instead of replaying every missed occurrence", async () => {
    const s = stores([claim({ misfirePolicy: { type: "skip" } })])
    const result = await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(result.jobsEnqueued).toBe(1)
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ lastStatus: "fired", nextRunAt: new Date("2026-08-01T10:35:00Z"), occurrencesFired: 1 }))
  })

  it("honours overlap skip for every misfire policy", async () => {
    for (const misfire of ["skip", "fire_now", "queue_all"] as const) {
      const s = stores([claim({ misfirePolicy: { type: misfire }, overlapPolicy: { type: "skip" } })])
      const result = await materializeDueSchedules({ ...s, workerId: "w", now })
      expect(result.jobsEnqueued).toBe(1)
    }
  })
})

describe("remainingOccurrences during catch-up", () => {
  it("never enqueues more occurrences than remain and reports how many fired", async () => {
    const s = stores([claim({ misfirePolicy: { type: "queue_all" }, lifecycle: { paused: false, remainingOccurrences: 2 } })])
    const result = await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(result.jobsEnqueued).toBe(2)
    expect(s.enqueue.mock.calls.map(([args]) => args.job.runAt?.toISOString())).toEqual(["2026-08-01T10:00:00.000Z", "2026-08-01T10:05:00.000Z"])
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ lastStatus: "fired", occurrencesFired: 2 }))
  })

  it("reports every enqueued occurrence of an uncapped catch-up", async () => {
    const s = stores([claim({ misfirePolicy: { type: "queue_all" } })])
    await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ occurrencesFired: 7 }))
  })

  it("counts no occurrence when overlap declines the run", async () => {
    // The earlier occurrence is still running: reported by the prior-job lookup (a claim's lastStatus "running" is only the lease marker).
    const s = stores([claim({ overlapPolicy: { type: "skip" } })])
    vi.mocked(s.jobStore.getLatestPriorScheduleExecution).mockResolvedValue({ id: "earlier", status: "running" } as StoredJob)
    await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(s.enqueue).not.toHaveBeenCalled()
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.not.objectContaining({ occurrencesFired: expect.any(Number) as number }))
  })
})

describe("failing schedules back off", () => {
  it("keeps the occurrence but defers the next claim by the first failure's delay", async () => {
    const first = stores([claim({ payload: "not-json" })])
    await expect(materializeDueSchedules({ ...first, workerId: "w", now })).resolves.toMatchObject({ errors: ["Schedule payload is not valid JSON."] })
    expect(first.advanceSchedule).toHaveBeenCalledTimes(1)
    expect(first.advanceSchedule).toHaveBeenCalledWith({ scheduleId: "s1", workerId: "w", fence: scheduleFence("s1", "worker-1", "claim-1"), nextRunAt: new Date("2026-08-01T10:00:00Z"), lastRunAt: now, lastStatus: "failed", lastError: "Schedule payload is not valid JSON.", retryAt: new Date(now.getTime() + 5_000) })
  })

  it.each([
    [0, 5_000], [1, 10_000], [2, 20_000], [3, 40_000], [7, 640_000], [8, 900_000], [9, 900_000], [100, 900_000],
    [MAX_SCHEDULE_FAILURE_COUNT - 1, 900_000], [MAX_SCHEDULE_FAILURE_COUNT, 900_000],
  ])("sizes the delay from the persisted count: %i earlier failures in a row wait %i ms", async (earlier, delayMs) => {
    const s = stores([claim({ payload: "not-json", consecutiveFailures: earlier })])
    await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ lastStatus: "failed", retryAt: new Date(now.getTime() + delayMs) }))
  })

  it("ignores how long ago the previous failure was", async () => {
    for (const lastRunAt of [new Date(now.getTime() - 1), new Date(now.getTime() - 5_000), new Date(now.getTime() - 86_400_000), new Date(now.getTime() + 60_000)]) {
      const s = stores([claim({ payload: "not-json", lastStatus: "failed", lastRunAt, consecutiveFailures: 1 })])
      await materializeDueSchedules({ ...s, workerId: "w", now })
      expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ retryAt: new Date(now.getTime() + 10_000) }))
    }
  })

  it("applies a configured backoff and logs the failure number", async () => {
    const emit = vi.fn()
    const s = stores([claim({ payload: "not-json", consecutiveFailures: 4 })])
    await materializeDueSchedules({ ...s, workerId: "w", now, telemetry: { emit }, failureBackoff: { initialDelayMs: 1_000, maxDelayMs: 60_000 } })
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ retryAt: new Date(now.getTime() + 16_000) }))
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ attributes: expect.objectContaining({ message: "Schedule failure backoff", scheduleId: "s1", consecutiveFailures: 5, retryAt: new Date(now.getTime() + 16_000).toISOString() }) }))
  })

  it("clamps the retry time to the Date range, so a huge maxDelayMs fails one schedule and not the whole tick", async () => {
    const s = stores([claim({ scheduleId: "bad", fence: scheduleFence("s1", "worker-1", "claim-bad"), payload: "not-json", consecutiveFailures: 60 }), claim({ scheduleId: "healthy" })])
    const result = await materializeDueSchedules({ ...s, workerId: "w", now, failureBackoff: { initialDelayMs: 1, maxDelayMs: Number.MAX_SAFE_INTEGER } })
    expect(result.errors).toHaveLength(1)
    expect(result.schedulesProcessed).toBe(1)
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "bad", lastStatus: "failed", retryAt: new Date(8_640_000_000_000_000) }))
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "healthy", lastStatus: "fired" }))
  })

  it.each([undefined, null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_SCHEDULE_FAILURE_COUNT + 1, "2"])("refuses a claim whose consecutiveFailures is %s without writing to it, and still runs the other claims", async (count) => {
    const broken = { ...claim({ scheduleId: "broken", fence: scheduleFence("s1", "worker-1", "claim-b") }), consecutiveFailures: count } as unknown as FencedScheduleClaim
    const s = stores([broken, claim({ scheduleId: "healthy" })])
    const result = await materializeDueSchedules({ ...s, workerId: "w", now })
    expect(result.errors).toEqual(["Schedule broken was claimed without a valid consecutiveFailures count; the ScheduleStore must return the persisted failure counter."])
    expect(result.schedulesProcessed).toBe(1)
    expect(s.advanceSchedule).toHaveBeenCalledTimes(1)
    expect(s.advanceSchedule).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "healthy", lastStatus: "fired" }))
    expect(s.enqueue).toHaveBeenCalledTimes(1)
    expect(s.scheduleStore.renewScheduleLease).not.toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "broken" }))
  })

  it("rejects an invalid failure backoff", async () => {
    const s = stores([])
    for (const failureBackoff of [{ initialDelayMs: 0, maxDelayMs: 10 }, { initialDelayMs: 10, maxDelayMs: 5 }, { initialDelayMs: 1.5, maxDelayMs: 5 }, { initialDelayMs: 1, maxDelayMs: 5.5 }, { initialDelayMs: 1, maxDelayMs: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(materializeDueSchedules({ ...s, workerId: "w", now, failureBackoff })).rejects.toThrow(ConfigurationError)
      await expect(materializeDueSchedules({ ...s, workerId: "w", now, failureBackoff })).rejects.toThrow("Schedule failureBackoff requires positive integer delays with maxDelayMs >= initialDelayMs.")
    }
    expect(s.scheduleStore.claimDueSchedules).not.toHaveBeenCalled()
    await expect(materializeDueSchedules({ ...s, workerId: "w", now, failureBackoff: { initialDelayMs: 7, maxDelayMs: 7 } })).resolves.toMatchObject({ errors: [] })
  })
})

describe("scheduleFailureBackoffDelayMs", () => {
  const backoff = { initialDelayMs: 5_000, maxDelayMs: 900_000 }

  it("doubles the initial delay with each consecutive failure", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => scheduleFailureBackoffDelayMs(n, backoff))).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000])
  })

  it("clamps at maxDelayMs, including the exact boundary", () => {
    expect(scheduleFailureBackoffDelayMs(9, backoff)).toBe(900_000)
    expect(scheduleFailureBackoffDelayMs(3, { initialDelayMs: 250, maxDelayMs: 1_000 })).toBe(1_000)
    expect(scheduleFailureBackoffDelayMs(4, { initialDelayMs: 250, maxDelayMs: 1_000 })).toBe(1_000)
    expect(scheduleFailureBackoffDelayMs(2, { initialDelayMs: 250, maxDelayMs: 1_000 })).toBe(500)
    expect(scheduleFailureBackoffDelayMs(1, { initialDelayMs: 7, maxDelayMs: 7 })).toBe(7)
    expect(scheduleFailureBackoffDelayMs(50, { initialDelayMs: 7, maxDelayMs: 7 })).toBe(7)
  })

  it("never overflows: the exponent is capped, so any count up to the safe-integer limit yields maxDelayMs", () => {
    const widest = { initialDelayMs: 1, maxDelayMs: Number.MAX_SAFE_INTEGER }
    expect(scheduleFailureBackoffDelayMs(53, widest)).toBe(2 ** 52)
    expect(scheduleFailureBackoffDelayMs(54, widest)).toBe(Number.MAX_SAFE_INTEGER)
    for (const n of [55, 1_024, 1_025, 2_000, MAX_SCHEDULE_FAILURE_COUNT, Number.MAX_SAFE_INTEGER]) {
      expect(scheduleFailureBackoffDelayMs(n, widest)).toBe(Number.MAX_SAFE_INTEGER)
      expect(scheduleFailureBackoffDelayMs(n, backoff)).toBe(900_000)
      expect(scheduleFailureBackoffDelayMs(n, { initialDelayMs: Number.MAX_SAFE_INTEGER, maxDelayMs: Number.MAX_SAFE_INTEGER })).toBe(Number.MAX_SAFE_INTEGER)
    }
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("rejects %s consecutive failures", (n) => {
    expect(() => scheduleFailureBackoffDelayMs(n, backoff)).toThrow(ConfigurationError)
    expect(() => scheduleFailureBackoffDelayMs(n, backoff)).toThrow("Schedule consecutiveFailures must be a positive integer.")
  })

  it("rejects an invalid backoff", () => {
    expect(() => scheduleFailureBackoffDelayMs(1, { initialDelayMs: 0, maxDelayMs: 1 })).toThrow(ConfigurationError)
    expect(() => scheduleFailureBackoffDelayMs(1, { initialDelayMs: 2, maxDelayMs: 1 })).toThrow(ConfigurationError)
    expect(validateScheduleFailureBackoff(backoff)).toBe(backoff)
  })
})
