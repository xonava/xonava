import { describe, expect, it } from "vitest"
import { coercePolicyValue, PolicyValidationError, type AbacFieldType } from "../coercePolicyValue"

function failure(run: () => unknown): PolicyValidationError {
  try {
    run()
  } catch (error) {
    return error as PolicyValidationError
  }
  throw new Error("expected the call to throw")
}

function expectInvalid(type: AbacFieldType, value: unknown, message: string, details?: unknown): void {
  const error = failure(() => coercePolicyValue({ type, value }))
  expect(error).toBeInstanceOf(PolicyValidationError)
  expect(error.name).toBe("PolicyValidationError")
  expect(error.message).toBe(message)
  expect(error.details).toEqual(details)
}

describe("coercePolicyValue exact outcomes", () => {
  it("names the error class", () => {
    expect(new PolicyValidationError("x").name).toBe("PolicyValidationError")
    expect(new PolicyValidationError("x", { a: 1 }).details).toEqual({ a: 1 })
  })

  it("coerces numbers from finite numbers and numeric strings only", () => {
    expect(coercePolicyValue({ type: "number", value: " 12 " })).toBe(12)
    expect(coercePolicyValue({ type: "number", value: null })).toBeNull()
    expectInvalid("number", "  ", "Policy value refused: it is not a finite number. Fix: declare the policy value as a number, or a numeric string.", { value: "  " })
    expectInvalid("number", "", "Policy value refused: it is not a finite number. Fix: declare the policy value as a number, or a numeric string.", { value: "" })
    expectInvalid("number", Number.POSITIVE_INFINITY, "Policy value refused: it is not a finite number. Fix: declare the policy value as a number, or a numeric string.", { value: Number.POSITIVE_INFINITY })
    expectInvalid("number", true, "Policy value refused: it is not a finite number. Fix: declare the policy value as a number, or a numeric string.", { value: true })
    expectInvalid("number", [], "Policy value refused: it is not a finite number. Fix: declare the policy value as a number, or a numeric string.", { value: [] })
  })

  it("coerces booleans from booleans and their string spellings", () => {
    expect(coercePolicyValue({ type: "boolean", value: true })).toBe(true)
    expect(coercePolicyValue({ type: "boolean", value: false })).toBe(false)
    expect(coercePolicyValue({ type: "boolean", value: "true" })).toBe(true)
    expect(coercePolicyValue({ type: "boolean", value: "false" })).toBe(false)
    expectInvalid("boolean", "TRUE", "Policy value refused: it is not a boolean. Fix: declare the policy value as true or false.", { value: "TRUE" })
    expectInvalid("boolean", 1, "Policy value refused: it is not a boolean. Fix: declare the policy value as true or false.", { value: 1 })
    expectInvalid("boolean", null, "Policy value refused: it is not a boolean. Fix: declare the policy value as true or false.", { value: null })
  })

  it("coerces dates from Date objects and strict strings", () => {
    const date = new Date("2026-01-02T03:04:05.678Z")
    const copy = coercePolicyValue({ type: "datetime", value: date })
    expect(copy).toEqual(date)
    expect(copy).not.toBe(date)
    expect(coercePolicyValue({ type: "date", value: date })).toEqual(date)
    expect(coercePolicyValue({ type: "date", value: "2026-01-02" })).toEqual(new Date("2026-01-02T00:00:00.000Z"))
    expect(coercePolicyValue({ type: "datetime", value: "2026-01-02T03:04:05+01:00" })).toEqual(new Date("2026-01-02T02:04:05.000Z"))
    expectInvalid("date", new Date(Number.NaN), "Policy value refused: it is not a valid date. Fix: declare the policy value as a Date or an RFC 3339 string.")
    expectInvalid("datetime", new Date(Number.NaN), "Policy value refused: it is not a valid date. Fix: declare the policy value as a Date or an RFC 3339 string.")
    expectInvalid("date", "2026-01-02T03:04:05Z", "Policy value refused: it is not a valid RFC 3339 date. Fix: declare a YYYY-MM-DD date.")
    expectInvalid("datetime", "2026-01-02", "Policy value refused: it is not a valid RFC 3339 datetime. Fix: declare a datetime with an offset, such as 2026-01-01T00:00:00Z.")
    expectInvalid("date", "2026-02-30", "Policy value refused: it is not a valid RFC 3339 date. Fix: declare a YYYY-MM-DD date.")
    expectInvalid("date", 5, "Policy value refused: it is not a valid date. Fix: declare the policy value as a Date or an RFC 3339 string.")
    expectInvalid("datetime", null, "Policy value refused: it is not a valid date. Fix: declare the policy value as a Date or an RFC 3339 string.")
    expectInvalid("date", { not: "a date" }, "Policy value refused: it is not a valid date. Fix: declare the policy value as a Date or an RFC 3339 string.")
  })

  it("rejects scalars for string arrays with the list-operator hint", () => {
    expectInvalid("string-array", "x", "string-array values must be provided through a list operator (in, includesAny, includesAll)")
  })

  it("coerces strings and identifiers", () => {
    for (const type of ["string", "identifier"] as const) {
      expect(coercePolicyValue({ type, value: "x" })).toBe("x")
      expect(coercePolicyValue({ type, value: 5 })).toBe("5")
      expect(coercePolicyValue({ type, value: -1.5 })).toBe("-1.5")
      expect(coercePolicyValue({ type, value: true })).toBe("true")
      expect(coercePolicyValue({ type, value: false })).toBe("false")
      expect(coercePolicyValue({ type, value: null })).toBeNull()
      expectInvalid(type, Number.NaN, `Policy value refused: a value of type number cannot be used as ${type}. Fix: declare the policy value as a ${type}.`, { value: Number.NaN })
      expectInvalid(type, Number.POSITIVE_INFINITY, `Policy value refused: a value of type number cannot be used as ${type}. Fix: declare the policy value as a ${type}.`, { value: Number.POSITIVE_INFINITY })
      expectInvalid(type, undefined, `Policy value refused: a value of type undefined cannot be used as ${type}. Fix: declare the policy value as a ${type}.`, { value: undefined })
      expectInvalid(type, {}, `Policy value refused: a value of type object cannot be used as ${type}. Fix: declare the policy value as a ${type}.`, { value: {} })
      expectInvalid(type, 10n, `Policy value refused: a value of type bigint cannot be used as ${type}. Fix: declare the policy value as a ${type}.`, { value: 10n })
    }
  })

  it("treats an unknown type like a string", () => {
    expect(coercePolicyValue({ type: "other" as never, value: 5 })).toBe("5")
    expectInvalid("other" as never, {}, "Policy value refused: a value of type object cannot be used as other. Fix: declare the policy value as a other.", { value: {} })
  })
})
