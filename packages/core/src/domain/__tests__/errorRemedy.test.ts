import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, FrameworkCoreError, UntypedEffectError } from "../errors"
import { ReadConsistencyUnprovableError } from "../../query/readConsistency"

describe("FrameworkCoreError.remedy", () => {
  it("is the text after the Fix clause, without the final period", () => {
    const error = new ConfigurationError('Entity "a" has no version field, so updates could overwrite each other. Fix: declare entity.versionField as a numeric field.')
    expect(error.remedy).toBe("declare entity.versionField as a numeric field")
    expect(error.message).toContain("Fix: declare entity.versionField")
  })

  it("keeps everything after Fix: up to the final period", () => {
    expect(new ConfigurationError("It broke. Fix: do this, then that.").remedy).toBe("do this, then that")
  })

  it("is absent when the message has no Fix clause", () => {
    const error = new ConfigurationError("maxAttempts must be a positive integer")
    expect(error.remedy).toBeUndefined()
    expect(Object.hasOwn(error, "remedy")).toBe(false)
  })

  it("is not enumerable and never reaches JSON or a spread copy", () => {
    const error = new ConfigurationError("It broke. Fix: change the thing.")
    expect(Object.keys(error)).not.toContain("remedy")
    expect(JSON.stringify(error)).not.toContain("remedy")
    expect(JSON.stringify(error)).not.toContain("change the thing")
    expect({ ...error }).not.toHaveProperty("remedy")
    expect(() => { (error as { remedy?: string }).remedy = "x" }).toThrow()
  })

  it("is carried by every subclass that passes a message, and does not change the safe message or code", () => {
    const effect = new UntypedEffectError("An effect has no kind. Fix: create it with commitOnlyEffect.")
    expect(effect.remedy).toBe("create it with commitOnlyEffect")
    expect(effect.code).toBe("UNTYPED_EFFECT")
    expect(effect.safeMessage).toBe("Internal Server Error")
    expect(effect).toBeInstanceOf(FrameworkCoreError)
    const forbidden = new ForbiddenError()
    expect(forbidden.remedy).toBeUndefined()
    expect(forbidden.safeMessage).toBe("Forbidden")
  })

  it("is present on a composed read consistency refusal for every reason", () => {
    for (const reason of ["no-transaction", "transaction-source-unavailable", "source-not-proven", "no-source", "lag-unknown", "lag-exceeded"] as const) {
      const error = new ReadConsistencyUnprovableError("strong", reason)
      expect(error.remedy).toBeTruthy()
      expect(error.reason).toBe(reason)
      expect(error).toBeInstanceOf(ConfigurationError)
    }
  })
})
