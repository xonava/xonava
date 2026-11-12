import { describe, expect, it } from "vitest"
import { MAX_IDEMPOTENCY_LEASE_MS } from "@xonava/core/events"
import { MAX_LEASE_DURATION_MS, validateLeaseDuration } from "../lease"

describe("idempotency lease and retention bound", () => {
  it("keeps the longest accepted reservation lease equal to the shortest abandoned retention", () => {
    expect(MAX_LEASE_DURATION_MS).toBe(MAX_IDEMPOTENCY_LEASE_MS)
    expect(validateLeaseDuration(MAX_IDEMPOTENCY_LEASE_MS)).toBe(MAX_IDEMPOTENCY_LEASE_MS)
    expect(() => validateLeaseDuration(MAX_IDEMPOTENCY_LEASE_MS + 1)).toThrow()
  })
})
