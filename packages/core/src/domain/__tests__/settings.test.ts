import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../errors"
import { assertOptionNames, assertSettings, resolveNumberSetting, resolveSettings, settingValues, type SettingRules } from "../settings"

interface Sample { readonly ttlMs?: number; readonly mode?: string; readonly cap?: number }
const RULES: SettingRules<Sample> = { ttlMs: { default: 10, min: 2, max: 20 }, mode: { default: "a", oneOf: ["a", "b"] }, cap: { min: 0, max: 5 } }
const PLACES = ["runtime", "declaration", "call"] as const

describe("resolveSettings", () => {
  it("answers the defaults, and says so", () => {
    expect(resolveSettings("S", RULES, {})).toStrictEqual({ ttlMs: { value: 10, origin: "default" }, mode: { value: "a", origin: "default" }, cap: { value: undefined, origin: "default" } })
  })

  it("lets the nearest place win, per setting", () => {
    const resolved = resolveSettings<Sample>("S", RULES, { runtime: { ttlMs: 3, mode: "b", cap: 1 }, declaration: { ttlMs: 4, cap: 2 }, call: { ttlMs: 5 } })
    expect(resolved).toStrictEqual({ ttlMs: { value: 5, origin: "call" }, mode: { value: "b", origin: "runtime" }, cap: { value: 2, origin: "declaration" } })
  })

  it("does not depend on the order the places are written in", () => {
    expect(resolveSettings<Sample>("S", RULES, { call: { ttlMs: 5 }, runtime: { ttlMs: 3 } }).ttlMs).toStrictEqual({ value: 5, origin: "call" })
  })

  it("counts undefined as not set", () => {
    expect(resolveSettings<Sample>("S", RULES, { runtime: { ttlMs: 3 }, call: { ttlMs: undefined } as never }).ttlMs).toStrictEqual({ value: 3, origin: "runtime" })
  })

  it.each(PLACES)("checks the %s place even when a nearer one wins", (place) => {
    expect(() => resolveSettings<Sample>("S", RULES, { call: { ttlMs: 5 }, [place]: { ttlMs: 21 } })).toThrow(new ConfigurationError(`S (${place}).ttlMs must be a whole number from 2 to 20 (default 10), got 21. Fix: set S (${place}).ttlMs inside that range, or remove it.`))
    expect(() => resolveSettings<Sample>("S", RULES, { [place]: { ttl: 5 } })).toThrow(new ConfigurationError(`S (${place}) has the unknown setting "ttl", which would have no effect. Fix: remove it, or use one of ttlMs, mode, cap.`))
  })

  it("is frozen, also inside", () => {
    const resolved = resolveSettings("S", RULES, {})
    expect(Object.isFrozen(resolved) && Object.isFrozen(resolved.ttlMs)).toBe(true)
  })
})

describe("assertSettings", () => {
  it("accepts the limits of a range and refuses what is outside, or no whole number", () => {
    for (const ttlMs of [2, 20]) expect(() => assertSettings("S", RULES, { ttlMs })).not.toThrow()
    for (const ttlMs of [1, 21, 2.5, Number.NaN, Infinity, "5", null]) expect(() => assertSettings("S", RULES, { ttlMs })).toThrow(/S\.ttlMs must be a whole number from 2 to 20/)
  })

  it("leaves the default out of the message when there is none", () => {
    expect(() => assertSettings("S", RULES, { cap: 6 })).toThrow("S.cap must be a whole number from 0 to 5, got 6.")
  })

  it("refuses a word that is not offered", () => {
    expect(() => assertSettings("S", RULES, { mode: "b" })).not.toThrow()
    expect(() => assertSettings("S", RULES, { mode: "c" })).toThrow(new ConfigurationError("S.mode must be one of a, b (default a), got c. Fix: use one of them, or remove S.mode."))
  })

  it("refuses names every object has", () => {
    for (const name of ["constructor", "toString"]) expect(() => assertSettings("S", RULES, { [name]: 5 })).toThrow(/unknown setting/)
    expect(() => assertSettings("S", RULES, JSON.parse('{"__proto__": 5}'))).toThrow(/unknown setting "__proto__"/)
  })

  it("takes an object or nothing", () => {
    expect(() => assertSettings("S", RULES, undefined)).not.toThrow()
    for (const given of [null, [], "x", 5]) expect(() => assertSettings("S", RULES, given)).toThrow(new ConfigurationError("S must be an object of settings. Fix: use ttlMs, mode, cap."))
  })
})

describe("resolveNumberSetting", () => {
  it("answers the value, or the default when it is absent, and checks the range", () => {
    const rule = { default: 10, min: 2, max: 20 }
    expect([resolveNumberSetting("n", rule, undefined), resolveNumberSetting("n", rule, 2), resolveNumberSetting("n", rule, 20)]).toEqual([10, 2, 20])
    for (const value of [1, 21, 2.5, null]) expect(() => resolveNumberSetting("n", rule, value as number)).toThrow(/^n must be a whole number from 2 to 20 \(default 10\)/)
  })
})

describe("settingValues", () => {
  it("answers the values alone, or only the given ones", () => {
    const resolved = resolveSettings<Sample>("S", RULES, { runtime: { mode: "b" } })
    expect(settingValues(resolved)).toStrictEqual({ ttlMs: 10, mode: "b" })
    expect(settingValues(resolved, "given")).toStrictEqual({ mode: "b" })
    expect(Object.isFrozen(settingValues(resolved))).toBe(true)
  })
})

describe("assertOptionNames", () => {
  const names = { a: true, b: true } as const
  it("accepts known names and refuses any other, also one every object has", () => {
    expect(() => assertOptionNames<{ a?: number; b?: number }>("Thing", names, { a: 1 })).not.toThrow()
    for (const name of ["c", "toString"]) expect(() => assertOptionNames<{ a?: number; b?: number }>("Thing", names, { [name]: 1 } as never)).toThrow(new ConfigurationError(`Thing has the unknown setting "${name}", which would have no effect. Fix: remove it, or use one of a, b.`))
  })
})
