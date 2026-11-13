import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import {
  DEFAULT_IDEMPOTENCY_PRUNE_LIMIT, MAX_IDEMPOTENCY_LEASE_MS, MAX_IDEMPOTENCY_PRUNE_LIMIT, isIdempotencyRetentionPort, validateIdempotencyPrune,
} from "../durability/idempotency"

const retention = { completedTtlMs: 1, abandonedTtlMs: MAX_IDEMPOTENCY_LEASE_MS }

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return (error as Error).message
  }
  throw new Error("expected a ConfigurationError")
}

describe("validateIdempotencyPrune", () => {
  it("accepts the smallest safe retention and defaults the limit", () => {
    expect(validateIdempotencyPrune({ retention })).toEqual({ completedTtlMs: 1, abandonedTtlMs: MAX_IDEMPOTENCY_LEASE_MS, limit: DEFAULT_IDEMPOTENCY_PRUNE_LIMIT })
    expect(Object.isFrozen(validateIdempotencyPrune({ retention }))).toBe(true)
    expect(DEFAULT_IDEMPOTENCY_PRUNE_LIMIT).toBe(1000)
    expect(MAX_IDEMPOTENCY_PRUNE_LIMIT).toBe(10_000)
    expect(MAX_IDEMPOTENCY_LEASE_MS).toBe(86_400_000)
  })

  it("accepts limits from 1 to the maximum", () => {
    expect(validateIdempotencyPrune({ retention, limit: 1 }).limit).toBe(1)
    expect(validateIdempotencyPrune({ retention, limit: MAX_IDEMPOTENCY_PRUNE_LIMIT }).limit).toBe(MAX_IDEMPOTENCY_PRUNE_LIMIT)
  })

  it("refuses a completed retention that is not a positive safe integer", () => {
    for (const completedTtlMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1" as never, undefined as never]) {
      expect(message(() => validateIdempotencyPrune({ retention: { ...retention, completedTtlMs } })), String(completedTtlMs)).toBe("Idempotency prune completedTtlMs must be a positive safe integer")
    }
  })

  it("refuses an abandoned retention shorter than the longest lease, or not a safe integer", () => {
    for (const abandonedTtlMs of [MAX_IDEMPOTENCY_LEASE_MS - 1, 0, MAX_IDEMPOTENCY_LEASE_MS + 0.5, Number.NaN, undefined as never]) {
      expect(message(() => validateIdempotencyPrune({ retention: { ...retention, abandonedTtlMs } })), String(abandonedTtlMs)).toBe("Idempotency prune abandonedTtlMs must be a safe integer of at least 86400000 ms, the longest lease")
    }
    expect(validateIdempotencyPrune({ retention: { ...retention, abandonedTtlMs: MAX_IDEMPOTENCY_LEASE_MS + 1 } }).abandonedTtlMs).toBe(MAX_IDEMPOTENCY_LEASE_MS + 1)
  })

  it("refuses a missing retention", () => {
    expect(message(() => validateIdempotencyPrune({} as never))).toBe("Idempotency prune completedTtlMs must be a positive safe integer")
  })

  it("refuses a limit outside 1 to the maximum or not an integer", () => {
    for (const limit of [0, -1, MAX_IDEMPOTENCY_PRUNE_LIMIT + 1, 1.5, Number.NaN, "5" as never]) {
      expect(message(() => validateIdempotencyPrune({ retention, limit })), String(limit)).toBe("Idempotency prune limit must be an integer from 1 to 10000")
    }
  })
})

describe("isIdempotencyRetentionPort", () => {
  it("recognizes an object with a prune function only", () => {
    expect(isIdempotencyRetentionPort({ prune: async () => ({ deleted: 0 }) })).toBe(true)
    for (const value of [null, undefined, {}, { prune: "no" }, "prune", 1]) expect(isIdempotencyRetentionPort(value), String(value)).toBe(false)
  })
})
