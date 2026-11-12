import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { DEFAULT_AUDIT_PRUNE_LIMIT, MAX_AUDIT_PRUNE_LIMIT, validateAuditPrune } from "../durability/audit"

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return (error as Error).message
  }
  throw new Error("expected a ConfigurationError")
}

describe("validateAuditPrune", () => {
  it("accepts a positive retention and defaults the limit", () => {
    expect(validateAuditPrune({ olderThanMs: 1 })).toEqual({ olderThanMs: 1, limit: 1000 })
    expect(validateAuditPrune({ olderThanMs: 9, limit: 1 })).toEqual({ olderThanMs: 9, limit: 1 })
    expect(validateAuditPrune({ olderThanMs: 9, limit: MAX_AUDIT_PRUNE_LIMIT }).limit).toBe(10_000)
    expect(DEFAULT_AUDIT_PRUNE_LIMIT).toBe(1000)
    expect(Object.isFrozen(validateAuditPrune({ olderThanMs: 1 }))).toBe(true)
  })

  it("refuses a retention that is not a positive safe integer", () => {
    for (const olderThanMs of [0, -5, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, undefined as never]) {
      expect(message(() => validateAuditPrune({ olderThanMs })), String(olderThanMs)).toBe("Audit prune olderThanMs must be a positive safe integer")
    }
  })

  it("refuses a limit outside 1 to the maximum or not an integer", () => {
    for (const limit of [0, -1, 10_001, 3.5, Number.NaN]) {
      expect(message(() => validateAuditPrune({ olderThanMs: 1, limit })), String(limit)).toBe("Audit prune limit must be an integer from 1 to 10000")
    }
  })
})
