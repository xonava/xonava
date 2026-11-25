import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import { createAbacAuthorizer } from "../abacAuthorizer"
import { enforceAbacWrite, markAbacPreImage } from "../abacWrite"
import { ForbiddenError, ValidationError } from "../errors"
import { Predicate, type PredicateNode } from "../predicate"
import type { NormalizedAbacPolicy, VerifiedAbacPolicyBundle } from "../abacTypes"

const MODULE = "strict.dates"

function policy(id: string, effect: "allow" | "deny", priority: number, when?: PredicateNode): NormalizedAbacPolicy {
  return {
    source: { policyId: id, scopeType: "tenant_default" },
    moduleKey: MODULE,
    effect,
    priority,
    payload: {
      actions: ["create", "update"],
      capabilities: [],
      conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } },
    },
    compiledConditions: when ?? Predicate.alwaysTrue(),
  }
}

function bundle(strictDate: boolean | undefined): Promise<VerifiedAbacPolicyBundle> {
  return bindAbacSecurityDigest({
    mode: "tenant", moduleKey: MODULE, context: { tenantId: "t1" }, defaultEffect: "deny",
    policies: [policy("deny", "deny", 10, Predicate.eq("dueOn", "2024-01-01")), policy("allow", "allow", 1)],
    fieldCatalog: {
      dueOn: { key: "dueOn", type: "date", operators: [], ...(strictDate === undefined ? {} : { strictDate }) },
      other: { key: "other", type: "date", operators: [], strictDate: false },
      name: { key: "name", type: "string", operators: [] },
    },
  })
}

const write = (b: VerifiedAbacPolicyBundle, value: unknown, action = "create") =>
  () => enforceAbacWrite({ bundle: b, action, record: { dueOn: value }, changedFields: ["dueOn"] })

describe("strict date fields (default: strictDate unset)", () => {
  it("is strict when strictDate is unset: a Date is rejected before authorization", async () => {
    const b = await bundle(undefined)
    expect(write(b, new Date("2024-01-02T00:00:00.000Z"))).toThrow(ValidationError)
    expect(write(b, new Date("2024-01-01T10:00:00.000Z"), "update")).toThrow(ValidationError)
    expect(write(b, 1704067200000)).toThrow(ValidationError)
    expect(write(b, "2024-02-29")).not.toThrow()
  })

  it("rejects a non-calendar string when strictDate is unset", async () => {
    const b = await bundle(undefined)
    expect(write(b, "2026-02-30")).toThrow(ValidationError)
    expect(write(b, "2026-01-01T00:00:00Z")).toThrow(ValidationError)
  })
})

describe("strict date fields", () => {
  it.each(["2024-02-29", "2026-12-31", "0001-01-01"])("accepts %s", async (v) => {
    expect(write(await bundle(true), v)).not.toThrow()
  })

  it("accepts leap day only in leap years", async () => {
    const b = await bundle(true)
    expect(write(b, "2024-02-29")).not.toThrow()
    expect(write(b, "2025-02-29")).toThrow(ValidationError)
    expect(write(b, "1900-02-29")).toThrow(ValidationError)
    expect(write(b, "2000-02-29")).not.toThrow()
  })

  it.each([
    "2026-02-30", "2026-13-01", "2026-00-10", "2026-01-00", "2026-04-31", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00+02:00", " 2026-01-01", "2026-01-01 ", "2026-01-01\n", "20260101", "2026-1-1", "", "tomorrow",
  ])("rejects string %j", async (v) => {
    const b = await bundle(true)
    for (const action of ["create", "update"]) expect(write(b, v, action)).toThrow(ValidationError)
  })

  it.each([
    ["UTC-midnight Date (a driver would serialize it in local time)", new Date("2024-01-02T00:00:00.000Z")],
    ["non-midnight Date", new Date("2024-01-01T12:00:00.000Z")],
    ["one millisecond past midnight", new Date("2024-01-02T00:00:00.001Z")],
    ["one millisecond before midnight", new Date("2024-01-01T23:59:59.999Z")],
    ["invalid Date", new Date(Number.NaN)],
    ["midnight in year 10000", new Date("+010000-01-01T00:00:00.000Z")],
    ["midnight in year -1", new Date("-000001-01-01T00:00:00.000Z")],
    ["number", 1704067200000],
    ["boolean", true],
    ["object", {}],
    ["array", ["2024-01-02"]],
  ])("rejects %s", async (_name, v) => {
    const b = await bundle(true)
    for (const action of ["create", "update"]) expect(write(b, v, action)).toThrow(ValidationError)
  })

  it("rejects a bad date as a validation error, ahead of the authorization decision", async () => {
    const b = await bundle(true)
    const forbiddenDay = new Date("2024-01-01T05:00:00.000Z")
    expect(write(b, forbiddenDay)).toThrow(ValidationError)
    expect(() => createAbacAuthorizer(b).assertWrite({ action: "create", record: { dueOn: forbiddenDay } })).toThrow(ValidationError)
  })

  it("allows null and absent values, and only checks written fields", async () => {
    const b = await bundle(true)
    expect(write(b, null)).not.toThrow(ValidationError)
    expect(write(b, undefined)).not.toThrow(ValidationError)
    expect(() => enforceAbacWrite({ bundle: b, action: "update", record: { dueOn: new Date("2024-01-05T09:00:00Z"), name: "x" }, changedFields: ["name"] })).not.toThrow()
    expect(() => enforceAbacWrite({ bundle: b, action: "update", record: markAbacPreImage({ dueOn: new Date("2024-01-05T09:00:00Z") }) })).not.toThrow()
  })

  it("applies per field: a non-strict date field in the same module is unchanged", async () => {
    const b = await bundle(true)
    expect(() => enforceAbacWrite({ bundle: b, action: "create", record: { other: new Date("2024-01-01T12:00:00.000Z") }, changedFields: ["other"] })).not.toThrow()
  })
})

describe("strict date validation errors", () => {
  it("names the field and states the accepted forms", async () => {
    const b = await bundle(true)
    for (const value of [new Date("2024-01-01T12:00:00.000Z"), 5]) {
      try {
        write(b, value)()
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError)
        expect((error as ValidationError).message).toBe("strict date fields take a YYYY-MM-DD string")
        expect((error as ValidationError).details).toEqual({ field: "dueOn" })
      }
    }
    try {
      write(b, "2025-02-29")()
      expect.unreachable()
    } catch (error) {
      expect((error as ValidationError).message).toBe("date fields take YYYY-MM-DD")
      expect((error as ValidationError).details).toEqual({ field: "dueOn" })
    }
  })
})

describe("non-strict date fields (strictDate: false opt-out, lenient)", () => {
  it("keeps accepting any Date as an instant", async () => {
    const b = await bundle(false)
    expect(write(b, new Date("2024-01-05T12:00:00.000Z"))).not.toThrow()
    expect(write(b, new Date("2024-01-01T00:00:00.000Z"))).toThrow(ForbiddenError)
    expect(write(b, "2024-01-01T00:00:00Z")).toThrow(ValidationError)
  })
})

describe("the date-equality deny gap", () => {
  // A server-side hook writes a Date (here not UTC midnight; a UTC-midnight one is also unsafe under a non-UTC TZ). Storage casts it
  // to the forbidden calendar date 2024-01-01 (for example when the session
  // zone is UTC), while the policy compares the instant with the literal and
  // the deny does not match.
  const sneaky = new Date("2024-01-01T10:00:00.000Z")

  it("slips past the deny with the strictDate: false opt-out", async () => {
    expect(write(await bundle(false), sneaky)).not.toThrow()
  })

  it.each([undefined, true])("is closed by default and with strictDate %j: the write is rejected as a validation error", async (flag) => {
    expect(write(await bundle(flag), sneaky)).toThrow(ValidationError)
    expect(write(await bundle(flag), sneaky, "update")).toThrow(ValidationError)
  })
})
