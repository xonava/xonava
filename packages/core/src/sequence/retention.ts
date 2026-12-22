import type { IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"
import { ConfigurationError } from "../domain/errors"
import { sequencePeriod, validateSequenceDefinition } from "./sequence"
import type { SequenceDefinition } from "./types"

export const MIN_SEQUENCE_KEEP_PERIODS = 2
export const DEFAULT_SEQUENCE_PRUNE_LIMIT = 1000
export const MAX_SEQUENCE_PRUNE_LIMIT = 10_000

/**
 * Deletes the counter rows of closed periods of one sequence: every row of `name` whose period sorts before `beforePeriod`. Periods are
 * fixed-width and zero-padded (`2026`, `2026-03`, `2026-03-09`), so string order is calendar order. A deleted period restarts at 1 if
 * it is allocated again, which is why the runner prune keeps the last periods and refuses a sequence that never resets.
 */
export interface SequencePruneRequest {
  readonly name: string
  readonly beforePeriod: string
  /** Rows deleted at most by this call; defaults to `DEFAULT_SEQUENCE_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface SequencePruneResult { readonly deleted: number }

/** A sequence store that can delete closed-period counter rows. Calls are safe to repeat and to overlap with allocation. */
export interface SequenceRetentionPort {
  prune(request: SequencePruneRequest, io?: IoContext): Promise<SequencePruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: SequencePruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

const PERIOD = /^\d{4}(-\d{2}(-\d{2})?)?$/

export function validateSequencePrune(request: SequencePruneRequest): { readonly name: string; readonly beforePeriod: string; readonly limit: number } {
  if (typeof request?.name !== "string" || request.name === "") throw new ConfigurationError("Sequence prune name must be a non-empty string. Fix: pass the sequence name.")
  if (typeof request.beforePeriod !== "string" || !PERIOD.test(request.beforePeriod)) throw new ConfigurationError("Sequence prune beforePeriod must be a year, month or day period such as 2026, 2026-03 or 2026-03-09. Fix: derive it with sequenceRetentionCutoff.")
  const limit = request.limit ?? DEFAULT_SEQUENCE_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEQUENCE_PRUNE_LIMIT) throw new ConfigurationError(`Sequence prune limit must be an integer from 1 to ${MAX_SEQUENCE_PRUNE_LIMIT}. Fix: pass a limit in that range.`)
  return Object.freeze({ name: request.name, beforePeriod: request.beforePeriod, limit })
}

/**
 * The first period a prune keeps: the current period of `definition` at `at` and the `keepPeriods - 1` before it stay. A sequence that never
 * resets has one period for good and cannot be pruned; keeping fewer than two periods would drop the period a late allocation (an `at` just
 * before a boundary) still needs.
 */
export function sequenceRetentionCutoff(definition: SequenceDefinition, keepPeriods: number, at: Date): string {
  const { name, reset, timeZone } = validateSequenceDefinition(definition)
  if (reset === "never") throw new ConfigurationError(`Sequence "${name}" never resets, so it has no closed periods. Fix: do not prune it.`)
  if (!Number.isSafeInteger(keepPeriods) || keepPeriods < MIN_SEQUENCE_KEEP_PERIODS) throw new ConfigurationError(`Sequence retention keepPeriods must be an integer of at least ${MIN_SEQUENCE_KEEP_PERIODS}. Fix: keep the current period and at least one before it.`)
  const [year = 1, month = 1, day = 1] = sequencePeriod(reset, at, timeZone).split("-").map(Number)
  const back = keepPeriods - 1
  // Calendar arithmetic on the period's own fields: no time zone or daylight saving shift applies to a calendar label.
  const date = new Date(0)
  date.setUTCFullYear(year, reset === "year" ? 0 : month - 1, 1)
  if (reset === "year") date.setUTCFullYear(year - back)
  else if (reset === "month") date.setUTCMonth(date.getUTCMonth() - back)
  else date.setUTCFullYear(year, month - 1, day - back)
  const y = date.getUTCFullYear()
  if (y < 1) return "0000"
  const pad = (value: number, width = 2) => String(value).padStart(width, "0")
  if (reset === "year") return pad(y, 4)
  return reset === "month" ? `${pad(y, 4)}-${pad(date.getUTCMonth() + 1)}` : `${pad(y, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}
