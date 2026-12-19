import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { Predicate } from "@xonava/core/domain"
import { assertOffsetDepth, boundedCounter, effectiveTotalMode, parseRequestedTotal, planListTotals, resolveListTotals, settleListTotals } from "../listTotals"

describe("resolveListTotals", () => {
  it("defaults to a bounded total of 10 000 rows and a depth of 10 000 rows", () => {
    expect(resolveListTotals(undefined, undefined)).toEqual({ mode: "bounded", cap: 10_000, maxOffset: 10_000 })
    expect(resolveListTotals({}, undefined)).toEqual({ mode: "bounded", cap: 10_000, maxOffset: 10_000 })
  })

  it("takes the declared settings", () => {
    expect(resolveListTotals({ total: "none", totalCap: 5, maxOffset: 50 }, undefined)).toEqual({ mode: "none", cap: 5, maxOffset: 50 })
    expect(resolveListTotals({ total: "exact" }, undefined).mode).toBe("exact")
  })

  it("keeps the tightest depth limit when both pagination and queryLimits declare one, and an explicit limit beats the default", () => {
    expect(resolveListTotals({ maxOffset: 30 }, 20).maxOffset).toBe(20)
    expect(resolveListTotals({ maxOffset: 20 }, 30).maxOffset).toBe(20)
    expect(resolveListTotals(undefined, 50_000).maxOffset).toBe(50_000)
    expect(resolveListTotals({ maxOffset: 0 }, undefined).maxOffset).toBe(0)
  })
})

describe("parseRequestedTotal", () => {
  it("returns nothing for an absent parameter and each valid mode", () => {
    expect(parseRequestedTotal(undefined)).toBeUndefined()
    for (const mode of ["exact", "bounded", "none"] as const) expect(parseRequestedTotal(mode)).toBe(mode)
  })

  it("refuses every other value, including near misses, with a Fix", () => {
    for (const bad of ["", "None", "NONE", " none", "false", "0", "all", "exact,none"]) {
      expect(() => parseRequestedTotal(bad), bad).toThrow(ValidationError)
      expect(() => parseRequestedTotal(bad)).toThrow(/Fix: send total=none/)
    }
  })

  it("does not echo an unbounded value back", () => {
    let message = ""
    try { parseRequestedTotal("x".repeat(500)) } catch (error) { message = (error as Error).message }
    expect(message.length).toBeLessThan(200)
  })
})

describe("effectiveTotalMode", () => {
  const modes = ["exact", "bounded", "none"] as const
  it("lets a request lower the cost, never raise it", () => {
    const expected: Record<string, Record<string, string>> = {
      exact: { exact: "exact", bounded: "bounded", none: "none" },
      bounded: { exact: "bounded", bounded: "bounded", none: "none" },
      none: { exact: "none", bounded: "none", none: "none" },
    }
    for (const configured of modes) for (const requested of modes) expect(effectiveTotalMode(configured, requested), `${configured} <- ${requested}`).toBe(expected[configured]![requested])
    for (const configured of modes) expect(effectiveTotalMode(configured, undefined)).toBe(configured)
  })
})

describe("assertOffsetDepth", () => {
  it("accepts the boundary and refuses one row beyond with a Fix that names cursor paging", () => {
    expect(() => assertOffsetDepth(3, 10, 20)).not.toThrow()
    expect(() => assertOffsetDepth(1, 100, 0)).not.toThrow()
    expect(() => assertOffsetDepth(4, 10, 20)).toThrow(ValidationError)
    expect(() => assertOffsetDepth(2, 21, 20)).toThrow(/maximum of 20\. Fix: .*cursor pagination/)
    expect(() => assertOffsetDepth(2, 1, 0)).toThrow(ValidationError)
  })
})

describe("planListTotals", () => {
  const offset = { cap: 100, offsetPage: true } as const
  it("none runs no count and probes the next page", () => {
    expect(planListTotals({ ...offset, mode: "none", maxCount: undefined })).toEqual({ countLimit: undefined, repositoryTotal: false, probeNextPage: true })
  })
  it("bounded counts one row past the cap", () => {
    expect(planListTotals({ ...offset, mode: "bounded", maxCount: undefined })).toEqual({ countLimit: 101, repositoryTotal: false, probeNextPage: false })
  })
  it("exact leaves the count to the repository when nothing guards the size", () => {
    expect(planListTotals({ ...offset, mode: "exact", maxCount: undefined })).toEqual({ countLimit: undefined, repositoryTotal: true, probeNextPage: false })
  })
  it("folds the maxCount guard into the one bounded count, whichever mode", () => {
    for (const maxCount of [5, 100, 5000]) {
      for (const mode of ["bounded", "exact", "none"] as const) {
        expect(planListTotals({ ...offset, mode, maxCount }).countLimit, `${mode} ${maxCount}`).toBe(maxCount + 1)
        expect(planListTotals({ ...offset, mode, maxCount }).repositoryTotal).toBe(false)
      }
    }
  })
  it("a cursor page counts only for the maxCount guard", () => {
    for (const mode of ["bounded", "exact", "none"] as const) {
      expect(planListTotals({ mode, cap: 100, maxCount: undefined, offsetPage: false })).toEqual({ countLimit: undefined, repositoryTotal: false, probeNextPage: false })
      expect(planListTotals({ mode, cap: 100, maxCount: 7, offsetPage: false })).toEqual({ countLimit: 8, repositoryTotal: false, probeNextPage: false })
    }
  })
})

describe("settleListTotals", () => {
  const base = { cap: 10, maxCount: undefined, offsetPage: true } as const
  it("reports a bounded total at cap - 1, cap and cap + 1 matching rows", () => {
    expect(settleListTotals({ ...base, mode: "bounded" }, 9)).toEqual({ rowCount: 9, rowCountCapped: false })
    expect(settleListTotals({ ...base, mode: "bounded" }, 10)).toEqual({ rowCount: 10, rowCountCapped: false })
    expect(settleListTotals({ ...base, mode: "bounded" }, 11)).toEqual({ rowCount: 10, rowCountCapped: true })
    expect(settleListTotals({ ...base, mode: "bounded" }, 0)).toEqual({ rowCount: 0, rowCountCapped: false })
  })
  it("reports an exact total as the count read under the guard, without a capped flag", () => {
    expect(settleListTotals({ ...base, mode: "exact", maxCount: 50 }, 33)).toEqual({ rowCount: 33 })
  })
  it("reports no total for none or for a cursor page", () => {
    expect(settleListTotals({ ...base, mode: "none", maxCount: 5 }, 3)).toEqual({})
    expect(settleListTotals({ ...base, mode: "bounded", offsetPage: false, maxCount: 5 }, 3)).toEqual({})
  })
  it("refuses a result above maxCount, at exactly maxCount + 1 and not at maxCount", () => {
    expect(() => settleListTotals({ ...base, mode: "bounded", maxCount: 5 }, 5)).not.toThrow()
    expect(() => settleListTotals({ ...base, mode: "bounded", maxCount: 5 }, 6)).toThrow("query result count exceeds the configured maximum of 5")
    expect(() => settleListTotals({ ...base, mode: "none", maxCount: 5 }, 6)).toThrow(ValidationError)
    expect(() => settleListTotals({ ...base, mode: "exact", maxCount: 5, offsetPage: false }, 6)).toThrow(ValidationError)
  })
})

describe("boundedCounter", () => {
  it("counts through the repository's bounded probe under the caller's filter", async () => {
    const countUpTo = vi.fn(async () => 4)
    const filter = Predicate.eq("name", "x")
    expect(await boundedCounter({ countUpTo }, "widget")(filter, 11)).toBe(4)
    expect(countUpTo).toHaveBeenCalledWith(filter, 11)
  })
  it("refuses a repository without countUpTo, before anything runs, instead of counting without a bound", () => {
    expect(() => boundedCounter({}, "widget")).toThrow(ConfigurationError)
    expect(() => boundedCounter({}, "widget")).toThrow(/widget does not implement countUpTo.*Fix:/)
    expect(() => boundedCounter({ countUpTo: "yes" as never }, "widget")).toThrow(ConfigurationError)
  })
})
