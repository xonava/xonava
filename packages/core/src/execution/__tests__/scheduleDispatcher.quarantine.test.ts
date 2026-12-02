import { describe, expect, it, vi } from "vitest"
import { scheduleFence } from "./fenceFixtures"
import { materializeDueSchedules } from "../scheduleDispatcher"
import type { FencedScheduleClaim, ScheduleStore } from "../scheduleStore"
import type { ClaimDueSchedulesArgs, JobStore, ScheduleQuarantine } from "../types"
import type { TelemetryPort } from "../../telemetry/telemetry"

const NOW = new Date("2026-08-05T11:00:00Z")
const claim = (overrides: Partial<FencedScheduleClaim> = {}): FencedScheduleClaim => ({
  scheduleId: "good", scope: "system", executionScope: { kind: "system", systemKey: "framework" }, jobType: "job", jobVersion: 1, tenantId: null, payload: "{}", cronExpression: "*/5 * * * *", timezone: "UTC",
  overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: new Date("2026-08-05T10:55:00Z"), lastRunAt: null, lastStatus: null, consecutiveFailures: 0, fence: scheduleFence("good", "worker-1", "token"), ...overrides,
})
const jobStore = () => ({ enqueue: vi.fn(async () => ({})), getById: vi.fn(), getByCorrelationId: vi.fn(async () => []), getLatestPriorScheduleExecution: vi.fn(async () => null), getByIdempotencyKey: vi.fn(async () => null) }) as unknown as JobStore

/** A store that quarantines `quarantined` while claiming `claims`, as a store with quarantine columns does. */
function storeQuarantining(claims: FencedScheduleClaim[], quarantined: ScheduleQuarantine[]) {
  const claimDueSchedules = vi.fn(async (args: ClaimDueSchedulesArgs) => { for (const entry of quarantined) args.onQuarantined?.(entry); return claims })
  const scheduleStore = { claimDueSchedules, advanceSchedule: vi.fn(async () => true), releaseSchedule: vi.fn(async () => true), renewScheduleLease: vi.fn(async () => true) } as ScheduleStore
  return { scheduleStore, claimDueSchedules }
}

describe("schedule dispatcher quarantine reporting", () => {
  it("runs the rest of the batch and returns what the store quarantined", async () => {
    const { scheduleStore, claimDueSchedules } = storeQuarantining([claim()], [{ scheduleId: "bad", reason: "invalid_scope" }])
    const result = await materializeDueSchedules({ scheduleStore, jobStore: jobStore(), workerId: "w", now: NOW })
    expect(result).toMatchObject({ schedulesProcessed: 1, jobsEnqueued: 1, errors: [], quarantined: [{ scheduleId: "bad", reason: "invalid_scope" }] })
    expect(claimDueSchedules).toHaveBeenCalledWith(expect.objectContaining({ workerId: "w", onQuarantined: expect.any(Function) }))
  })

  it("leaves `quarantined` out when nothing was quarantined", async () => {
    const { scheduleStore } = storeQuarantining([claim()], [])
    expect(await materializeDueSchedules({ scheduleStore, jobStore: jobStore(), workerId: "w", now: NOW })).not.toHaveProperty("quarantined")
  })

  it("emits one detail-free warning per quarantined schedule", async () => {
    const emit = vi.fn()
    const telemetry = { emit } as unknown as TelemetryPort
    const { scheduleStore } = storeQuarantining([], [{ scheduleId: "bad-1", reason: "invalid_scope" }, { scheduleId: "bad-2", reason: "invalid_scope" }])
    const result = await materializeDueSchedules({ scheduleStore, jobStore: jobStore(), workerId: "w", now: NOW, telemetry })
    expect(result.quarantined).toEqual([{ scheduleId: "bad-1", reason: "invalid_scope" }, { scheduleId: "bad-2", reason: "invalid_scope" }])
    const warnings = emit.mock.calls.map(([event]) => event as { level?: string; attributes?: Record<string, unknown> }).filter((event) => event.attributes?.message === "Schedule quarantined")
    expect(warnings).toHaveLength(2)
    expect(warnings.map((event) => event.attributes)).toEqual([
      expect.objectContaining({ message: "Schedule quarantined", workerId: "w", scheduleId: "bad-1", reason: "invalid_scope" }),
      expect.objectContaining({ message: "Schedule quarantined", workerId: "w", scheduleId: "bad-2", reason: "invalid_scope" }),
    ])
  })
})
