import type { IoContext } from "../operation/deadline"
import { fenceCovers, isFencingToken, type FencingToken } from "../domain/fencing"
import type {
  ScheduleClaim,
  ClaimDueSchedulesArgs,
  AdvanceScheduleArgs,
  ReleaseScheduleArgs,
} from "./types"

export type FencedScheduleClaim = ScheduleClaim & {
  /** Fresh fence (resource `schedule:<id>`) created by the store that owns the schedule lease. */
  fence: FencingToken
}

export type RenewScheduleLeaseArgs = {
  scheduleId: string
  fence: FencingToken
  now: Date
  extendByMs: number
  io?: IoContext
}

/** Kept as aliases: the fence now lives on the base argument types. */
export type FencedAdvanceScheduleArgs = AdvanceScheduleArgs
export type FencedReleaseScheduleArgs = ReleaseScheduleArgs

export interface ScheduleStore {
  /** Atomically claims due schedules; each returned claim carries a fresh `fence` over the lease. */
  claimDueSchedules(args: ClaimDueSchedulesArgs): Promise<FencedScheduleClaim[]>
  /** Advances the schedule only if the fence is still the live one; returns false (fenced out) on lease loss. */
  advanceSchedule(args: FencedAdvanceScheduleArgs): Promise<boolean>
  /** Releases the lease without advancing; fenced by the claim's fence. */
  releaseSchedule(args: FencedReleaseScheduleArgs): Promise<boolean>
  /**
   * Atomically verifies the fence and extends its lease, returning false
   * on lease loss or a stale, foreign or mismatched fence. The resulting expiry must move
   * monotonically forward: a delayed request with an older `now` must never
   * shorten the lease established by a newer request.
   */
  renewScheduleLease(args: RenewScheduleLeaseArgs): Promise<boolean>
}

/**
 * Optional operator surface of a schedule store that quarantines unreadable rows (see `ClaimDueSchedulesArgs.onQuarantined`).
 * A quarantined schedule is never claimed again until it is cleared.
 */
export interface ScheduleQuarantineAdmin {
  /**
   * Clears the quarantine of one schedule so it can be claimed again. Returns false when the schedule does not exist or is not
   * quarantined. Repair the row first: a row that still cannot be decoded is quarantined again by the next claim that reaches it.
   */
  clearScheduleQuarantine(scheduleId: string, io?: IoContext): Promise<boolean>
}

/** Validates that a schedule claim carries a fence for exactly that schedule (P1-08). */
export function assertFencedScheduleClaim(fence: FencingToken | null | undefined, scheduleId: string): asserts fence is FencingToken {
  if (!isFencingToken(fence) || !fenceCovers(fence, "schedule", scheduleId)) {
    throw new Error(`Schedule ${scheduleId} has no fence for this schedule; lease was not fenced`)
  }
}
