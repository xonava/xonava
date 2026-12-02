import { fencingTokensEqual, type FencingToken } from "@xonava/core/domain"
import type { FencedScheduleClaim, ScheduleStore } from "@xonava/core/execution"
import { scheduleFence } from "../src/fence-fixtures"

interface Row { id: string; owner: string | null; token: string | null; leaseUntil: number }

/** A caller-clocked in-memory schedule store with one lease per schedule: claims are fenced by (schedule, owner, token). */
export function createMemoryMultiScheduleStore(): ScheduleStore & { seed(id: string): void; reset(): void; expire(id: string): void } {
  const rows = new Map<string, Row>()
  let nextToken = 0
  const held = (row: Row | undefined, fence: FencingToken, now: number): boolean =>
    row !== undefined && row.owner !== null && row.token !== null && row.leaseUntil > now && fencingTokensEqual(fence, scheduleFence(row.id, row.owner, row.token))
  const claim = (row: Row): FencedScheduleClaim => ({
    scheduleId: row.id, scope: "platform", executionScope: { kind: "platform", platformKey: "default" }, jobType: "contract.job", jobVersion: 1, tenantId: null, payload: "{}", cronExpression: "* * * * *", timezone: "UTC",
    overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: new Date(0), lastRunAt: null, lastStatus: "running", consecutiveFailures: 0, fence: scheduleFence(row.id, row.owner!, row.token!),
  })
  return {
    seed: (id) => { rows.set(id, { id, owner: null, token: null, leaseUntil: 0 }) },
    reset: () => { rows.clear() },
    expire: (id) => { const row = rows.get(id); if (row) row.leaseUntil = 0 },
    claimDueSchedules: async ({ workerId, leaseDurationMs, now = new Date(), limit }) => {
      const due = [...rows.values()].filter((row) => row.leaseUntil <= now.getTime()).slice(0, limit)
      for (const row of due) { row.owner = workerId; row.token = `schedule-claim-${++nextToken}`; row.leaseUntil = now.getTime() + leaseDurationMs }
      return due.map(claim)
    },
    renewScheduleLease: async ({ scheduleId, fence, now, extendByMs }) => {
      const row = rows.get(scheduleId)
      if (!held(row, fence, now.getTime())) return false
      row!.leaseUntil = now.getTime() + extendByMs
      return true
    },
    advanceSchedule: async ({ scheduleId, fence }) => held(rows.get(scheduleId), fence, 0),
    releaseSchedule: async ({ scheduleId, fence }) => {
      const row = rows.get(scheduleId)
      if (!held(row, fence, 0)) return false
      row!.leaseUntil = 0
      return true
    },
  }
}
