import { ValidationError } from "@xonava/core/domain"
import { MAX_SCHEDULE_FAILURE_COUNT } from "@xonava/core/execution"

/**
 * The persisted consecutive-failure counter of a schedule (`failure_count`, `integer NOT NULL DEFAULT 0`).
 *
 * A failed advance stores `LEAST(failure_count, FAILURE_COUNT_INCREMENT_CEILING) + 1`: the counter stops at
 * MAX_SCHEDULE_FAILURE_COUNT, and clamping before the addition keeps `failure_count + 1` from overflowing a 32-bit
 * integer column. Every other advance stores 0.
 */
export const FAILURE_COUNT_INCREMENT_CEILING = MAX_SCHEDULE_FAILURE_COUNT - 1

/** Reads a schedule row's counter; anything but an integer in 0..MAX_SCHEDULE_FAILURE_COUNT is a corrupt row. */
export function readScheduleFailureCount(scheduleId: unknown, value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_SCHEDULE_FAILURE_COUNT) {
    throw new ValidationError(`Schedule ${String(scheduleId)} has a missing or invalid failure_count`)
  }
  return value as number
}
