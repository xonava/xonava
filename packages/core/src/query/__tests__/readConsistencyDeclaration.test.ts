import { describe, expect, it } from "vitest"
import { MAX_BOUNDED_STALE_LAG_MS, isReadConsistencyDeclaration, normalizeReadConsistency, ReadConsistencyUnprovableError, validateQueryPlan } from "../index.js"

describe("read consistency declarations", () => {
  it("accepts the four classes and session, and normalizes them", () => {
    for (const name of ["strong", "session", "transaction", "eventual"] as const) {
      expect(isReadConsistencyDeclaration(name)).toBe(true)
      expect(normalizeReadConsistency(name)).toEqual({ class: name, fallbackToPrimary: false })
    }
    expect(normalizeReadConsistency({ class: "bounded-stale", maxLagMs: 250 })).toEqual({ class: "bounded-stale", maxLagMs: 250, fallbackToPrimary: false })
    expect(normalizeReadConsistency({ class: "bounded-stale", maxLagMs: 0, fallbackToPrimary: true })).toEqual({ class: "bounded-stale", maxLagMs: 0, fallbackToPrimary: true })
    expect(normalizeReadConsistency({ class: "bounded-stale", maxLagMs: MAX_BOUNDED_STALE_LAG_MS }).maxLagMs).toBe(MAX_BOUNDED_STALE_LAG_MS)
    expect(Object.isFrozen(normalizeReadConsistency("strong"))).toBe(true)
  })
  it("requires a bound: the bare string and an unbounded object are not declarations", () => {
    expect(isReadConsistencyDeclaration("bounded-stale")).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale" })).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale", maxLagMs: MAX_BOUNDED_STALE_LAG_MS + 1 })).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale", maxLagMs: Infinity })).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale", maxLagMs: "5" })).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale", maxLagMs: 5, other: 1 })).toBe(false)
    expect(isReadConsistencyDeclaration({ class: "bounded-stale", maxLagMs: 5, fallbackToPrimary: 1 })).toBe(false)
  })
  it("accepts a JSON round trip but not an array, a class instance or an inherited bound", () => {
    expect(isReadConsistencyDeclaration(JSON.parse('{"class":"bounded-stale","maxLagMs":5}'))).toBe(true)
    expect(isReadConsistencyDeclaration([["class", "bounded-stale"]])).toBe(false)
    class Declaration { class = "bounded-stale"; maxLagMs = 5 }
    expect(isReadConsistencyDeclaration(new Declaration())).toBe(false)
    expect(isReadConsistencyDeclaration(Object.create({ class: "bounded-stale", maxLagMs: 5 }))).toBe(false)
    expect(isReadConsistencyDeclaration(null)).toBe(false)
    expect(isReadConsistencyDeclaration(undefined)).toBe(false)
  })
  it("is validated as part of the query plan", () => {
    expect(() => validateQueryPlan({ consistency: { class: "bounded-stale", maxLagMs: 10 } })).not.toThrow()
    expect(() => validateQueryPlan({ consistency: "transaction" })).not.toThrow()
    expect(() => validateQueryPlan({ consistency: "bounded-stale" as never })).toThrow("query consistency is invalid")
    expect(() => validateQueryPlan({ consistency: { class: "bounded-stale", maxLagMs: -1 } })).toThrow("query consistency is invalid")
  })
  it("the refusal is a typed configuration error carrying the class and reason", () => {
    const error = new ReadConsistencyUnprovableError("bounded-stale", "lag-exceeded", "r is 9s behind")
    expect(error).toMatchObject({ name: "ReadConsistencyUnprovableError", code: "CONFIGURATION_ERROR", requested: "bounded-stale", reason: "lag-exceeded" })
    expect(error.message).toBe("Read refused: consistency \"bounded-stale\" is not proven for the selected datasource (lag-exceeded: r is 9s behind), and a read never degrades to a weaker class. Fix: raise maxLagMs, set fallbackToPrimary: true, or read from the primary.")
    expect(new ReadConsistencyUnprovableError("strong", "no-source").message).toBe("Read refused: consistency \"strong\" is not proven for the selected datasource (no-source), and a read never degrades to a weaker class. Fix: bind at least one readable datasource to the runtime.")
  })
})
