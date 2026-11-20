import { describe, expect, it } from "vitest"
import { Predicate } from "../predicate"
import { evaluatePredicate, evaluatePredicateTruth, parseRfc3339Timestamp } from "../evaluatePredicate"

const truth = (value: unknown, predicate: ReturnType<typeof Predicate.eq>) => evaluatePredicateTruth({ v: value }, predicate)

describe("bigint row values", () => {
  it("compare exactly with bigints, including past 2^53", () => {
    const big = 2n ** 60n
    expect(truth(big, Predicate.eq("v", big as never))).toBe(true)
    expect(truth(big + 1n, Predicate.gt("v", big as never))).toBe(true)
    expect(truth(big, Predicate.lt("v", (big + 1n) as never))).toBe(true)
    expect(truth(big + 1n, Predicate.eq("v", big as never))).toBe(false)
  })

  it("compare exactly with safe-magnitude numbers, whatever the bigint's size", () => {
    expect(truth(5n, Predicate.gt("v", 1))).toBe(true)
    expect(truth(5n, Predicate.eq("v", 5))).toBe(true)
    expect(truth(5n, Predicate.lt("v", 5.5))).toBe(true)
    expect(truth(-5n, Predicate.lt("v", 0))).toBe(true)
    expect(truth(2n ** 70n, Predicate.gt("v", Number.MAX_SAFE_INTEGER))).toBe(true)
    expect(truth(0n, Predicate.eq("v", -0))).toBe(true)
    expect(truth(Number.MAX_SAFE_INTEGER, Predicate.eq("v", BigInt(Number.MAX_SAFE_INTEGER) as never))).toBe(true)
  })

  it("are UNKNOWN against numbers beyond the safe-integer magnitude, infinities and NaN (SQL coerces through binary64 there)", () => {
    expect(truth(2n ** 60n, Predicate.eq("v", 2 ** 60))).toBeNull()
    expect(truth(2n ** 60n + 1n, Predicate.gt("v", 2 ** 60))).toBeNull()
    expect(truth(1n, Predicate.lt("v", Infinity))).toBeNull()
    expect(truth(1n, Predicate.gt("v", Number.NaN))).toBeNull()
    expect(truth(2 ** 60, Predicate.eq("v", 2n ** 60n as never))).toBeNull()
  })

  it("are never equal to strings, booleans or instants", () => {
    expect(truth(5n, Predicate.eq("v", "5"))).toBeNull()
    expect(truth(1n, Predicate.eq("v", true))).toBeNull()
    expect(truth(1n, Predicate.eq("v", new Date(1)))).toBeNull()
    expect(evaluatePredicate({ v: 5n }, Predicate.not(Predicate.eq("v", "5")))).toBe(false)
  })
})

describe("NaN row values", () => {
  it("are UNKNOWN for every ordering, so a stored NaN never satisfies gt(n, 1)", () => {
    for (const make of [Predicate.gt, Predicate.gte, Predicate.lt, Predicate.lte, Predicate.eq]) expect(truth(Number.NaN, make("v", 1))).toBeNull()
    expect(evaluatePredicate({ v: Number.NaN }, Predicate.gt("v", 1))).toBe(false)
    expect(evaluatePredicate({ v: Number.NaN }, Predicate.not(Predicate.gt("v", 1)))).toBe(false)
  })
})

describe("milliseconds are the normative instant precision", () => {
  it("accepts fractions up to the millisecond and trailing zeros beyond it", () => {
    expect(parseRfc3339Timestamp("2026-01-02T00:00:00.123Z")).toBe(Date.parse("2026-01-02T00:00:00.123Z"))
    expect(parseRfc3339Timestamp("2026-01-02T00:00:00.123000Z")).toBe(Date.parse("2026-01-02T00:00:00.123Z"))
    expect(parseRfc3339Timestamp("2026-01-02T00:00:00.000000000+00:00")).toBe(Date.parse("2026-01-02T00:00:00Z"))
  })

  it("rejects any non-zero sub-millisecond digit", () => {
    for (const value of ["2026-01-02T00:00:00.0000001Z", "2026-01-02T00:00:00.123456Z", "2026-01-02T00:00:00.999999999Z", "2026-01-02T00:00:00.000001+02:00"]) {
      expect(parseRfc3339Timestamp(value), value).toBeNull()
    }
  })

  it("makes a sub-millisecond literal UNKNOWN against an instant", () => {
    const at = new Date("2026-01-02T00:00:00.000Z")
    expect(evaluatePredicateTruth({ at }, Predicate.eq("at", "2026-01-02T00:00:00.000001Z"))).toBeNull()
  })
})
