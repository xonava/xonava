import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { DEFAULT_JOB_PRUNE_LIMIT, MAX_JOB_PRUNE_LIMIT, MIN_JOB_RETENTION_MS, TERMINAL_JOB_STATUSES, validateJobProgressPrune, validateJobPrune } from "../jobRetention"

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return (error as Error).message
  }
  throw new Error("expected a ConfigurationError")
}

const LIMIT = "Job prune limit must be an integer from 1 to 10000"

describe("job retention constants", () => {
  it("prunes only the four sticky terminal statuses, after at least a day", () => {
    expect(TERMINAL_JOB_STATUSES).toEqual(["succeeded", "failed", "dead_letter", "cancelled"])
    expect(Object.isFrozen(TERMINAL_JOB_STATUSES)).toBe(true)
    expect(MIN_JOB_RETENTION_MS).toBe(86_400_000)
    expect(DEFAULT_JOB_PRUNE_LIMIT).toBe(1000)
    expect(MAX_JOB_PRUNE_LIMIT).toBe(10_000)
  })
})

describe("validateJobPrune", () => {
  it("accepts a retention of at least a day and defaults the limit", () => {
    expect(validateJobPrune({ completedTtlMs: MIN_JOB_RETENTION_MS })).toEqual({ completedTtlMs: MIN_JOB_RETENTION_MS, limit: 1000 })
    expect(validateJobPrune({ completedTtlMs: MIN_JOB_RETENTION_MS + 1, limit: 1 })).toEqual({ completedTtlMs: MIN_JOB_RETENTION_MS + 1, limit: 1 })
    expect(validateJobPrune({ completedTtlMs: MIN_JOB_RETENTION_MS, limit: 10_000 }).limit).toBe(10_000)
    expect(Object.isFrozen(validateJobPrune({ completedTtlMs: MIN_JOB_RETENTION_MS }))).toBe(true)
  })

  it("refuses a retention under a day or not a safe integer", () => {
    for (const completedTtlMs of [MIN_JOB_RETENTION_MS - 1, 1, 0, MIN_JOB_RETENTION_MS + 0.5, Number.NaN, undefined as never]) {
      expect(message(() => validateJobPrune({ completedTtlMs })), String(completedTtlMs)).toBe("Job prune completedTtlMs must be a safe integer of at least 86400000 ms")
    }
  })

  it("refuses an invalid limit", () => {
    for (const limit of [0, -1, 10_001, 2.5, Number.NaN]) expect(message(() => validateJobPrune({ completedTtlMs: MIN_JOB_RETENTION_MS, limit })), String(limit)).toBe(LIMIT)
  })
})

describe("validateJobProgressPrune", () => {
  it("defaults the limit, with or without a request", () => {
    expect(validateJobProgressPrune()).toEqual({ limit: 1000 })
    expect(validateJobProgressPrune({})).toEqual({ limit: 1000 })
    expect(validateJobProgressPrune({ limit: 7 })).toEqual({ limit: 7 })
    expect(Object.isFrozen(validateJobProgressPrune())).toBe(true)
  })

  it("refuses an invalid limit", () => {
    for (const limit of [0, 10_001, 1.5]) expect(message(() => validateJobProgressPrune({ limit })), String(limit)).toBe(LIMIT)
  })
})
