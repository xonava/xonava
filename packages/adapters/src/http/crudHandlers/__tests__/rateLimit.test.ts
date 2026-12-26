import { describe, expect, it } from "vitest"
import { entityRateLimit } from "../shared"
import type { EntityRateLimitSetting } from "@xonava/core/entity"

describe("entityRateLimit", () => {
  it.each(["atomic", "best-effort"] as const)(
    "preserves explicit %s consistency at the core boundary",
    (consistency) => {
      const setting: EntityRateLimitSetting = {
        max: 5,
        timeWindow: "1 minute",
        consistency,
        failureMode: "fail-closed",
        algorithm: "token-bucket",
        cost: 2,
      }

      expect(entityRateLimit(setting)).toEqual({
        config: { max: 5, timeWindow: "1 minute", algorithm: "token-bucket", cost: 2 },
        consistency,
        failureMode: "fail-closed",
      })
    }
  )

  it("is nothing without a setting, and keeps the caller's key", () => {
    const key = () => "k"
    expect(entityRateLimit(undefined)).toBeUndefined()
    expect(entityRateLimit({ max: 1, timeWindow: 1, consistency: "atomic", cost: 0, key })).toStrictEqual({ config: { max: 1, timeWindow: 1, cost: 0 }, consistency: "atomic", key })
  })

  it("does not add an undefined policy to the core request", () => {
    const setting: EntityRateLimitSetting = {
      max: 1,
      timeWindow: 1000,
      consistency: "atomic",
    }

    expect(entityRateLimit(setting)).toStrictEqual({
      config: { max: 1, timeWindow: 1000 },
      consistency: "atomic",
    })
  })
})
