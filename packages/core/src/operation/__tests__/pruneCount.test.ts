import { describe, expect, it } from "vitest"
import { PRUNE_COUNT_CAP, pruneCountOf } from "../pruneCount"

describe("dry-run prune counts", () => {
  it("reports the count below the cap, and caps it at the cap", () => {
    expect(PRUNE_COUNT_CAP).toBe(10_000)
    expect(pruneCountOf(0, 10)).toEqual({ count: 0, capped: false })
    expect(pruneCountOf(9, 10)).toEqual({ count: 9, capped: false })
    expect(pruneCountOf(10, 10)).toEqual({ count: 10, capped: true })
    expect(pruneCountOf(25, 10)).toEqual({ count: 10, capped: true })
  })
  it("treats an unreadable or negative driver value as nothing, and truncates a fraction", () => {
    expect(pruneCountOf(Number.NaN, 10)).toEqual({ count: 0, capped: false })
    expect(pruneCountOf(-4, 10)).toEqual({ count: 0, capped: false })
    expect(pruneCountOf(2.9, 10)).toEqual({ count: 2, capped: false })
  })
})
