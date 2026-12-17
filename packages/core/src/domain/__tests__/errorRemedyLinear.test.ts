import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../errors"

// The pattern the remedy used to be parsed with. Kept here only as the reference the linear parser must agree with.
const LEGACY_REMEDY = /\bFix: ([^]+?)\.?\s*$/

describe("FrameworkCoreError.remedy parsing", () => {
  const cases = [
    "It broke. Fix: do this.",
    "It broke. Fix: do this",
    "It broke. Fix: do this.   ",
    "It broke. Fix: do this..",
    "It broke. Fix: do this .",
    "It broke. Fix: .",
    "It broke. Fix: a",
    "It broke. Fix:   spaced out.\n",
    "Fix: at the start.",
    "PreFix: not a word boundary.",
    "One Fix: first. Fix: second.",
    "No clause at all.",
    "Fix:",
    "Fix: ",
    "It broke. Fix: multi\nline\nremedy.",
  ]

  it.each(cases)("agrees with the previous regular expression for %j", (message) => {
    expect(new ConfigurationError(message).remedy).toBe(LEGACY_REMEDY.exec(message)?.[1])
  })

  it("is absent when the Fix clause is only whitespace (the old pattern returned the first whitespace character)", () => {
    expect(new ConfigurationError("It broke. Fix: \n  ").remedy).toBeUndefined()
    expect(new ConfigurationError("It broke. Fix: \t").remedy).toBeUndefined()
  })

  it("stays linear on long runs of whitespace after the marker", () => {
    const message = `It broke. Fix: x${" \t".repeat(100_000)}y`
    const started = performance.now()
    const remedy = new ConfigurationError(message).remedy
    expect(performance.now() - started).toBeLessThan(500)
    expect(remedy?.endsWith("y")).toBe(true)
  })
})
