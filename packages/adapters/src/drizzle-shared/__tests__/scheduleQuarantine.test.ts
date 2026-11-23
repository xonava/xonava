import { describe, expect, it, vi } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { decodeScheduleScope, isInvalidScheduleScope, reportScheduleQuarantine } from "../scheduleQuarantine"

const thrown = (run: () => unknown): unknown => { try { run() } catch (error) { return error } return undefined }

describe("schedule scope decoding", () => {
  it("decodes the three scopes with their identity", () => {
    expect(decodeScheduleScope("s", "tenant", "t1", null)).toEqual({ scope: "tenant", executionScope: { kind: "tenant", tenantId: "t1" } })
    expect(decodeScheduleScope("s", "platform", null, "ops")).toEqual({ scope: "platform", executionScope: { kind: "platform", platformKey: "ops" } })
    expect(decodeScheduleScope("s", "system", null, undefined)).toEqual({ scope: "system", executionScope: { kind: "system", systemKey: "framework" } })
  })

  it("raises a marked ValidationError naming the schedule for an unknown scope and for an identity that does not fit", () => {
    const unknown = thrown(() => decodeScheduleScope("sx", "bogus", null, null))
    expect(unknown).toBeInstanceOf(ValidationError)
    expect((unknown as Error).message).toBe("Schedule sx has a missing or invalid scope")
    for (const [scope, tenant, key] of [["tenant", null, null], ["system", "t1", null], ["platform", null, " "], ["tenant", "t1", "k"]] as const) {
      const error = thrown(() => decodeScheduleScope("sy", scope, tenant, key))
      expect(error, scope).toBeInstanceOf(ValidationError)
      expect((error as Error).message, scope).toBe("Schedule sy has an invalid scope identity")
      expect(isInvalidScheduleScope(error), scope).toBe(true)
    }
    expect(isInvalidScheduleScope(unknown)).toBe(true)
  })

  it("marks only the errors it raised", () => {
    expect(isInvalidScheduleScope(new ValidationError("Schedule s has a missing or invalid scope"))).toBe(false)
    expect(isInvalidScheduleScope("text")).toBe(false)
    expect(isInvalidScheduleScope(undefined)).toBe(false)
  })
})

describe("schedule quarantine reporting", () => {
  it("passes the id and reason to the observer, and survives a missing or throwing one", () => {
    const seen = vi.fn()
    reportScheduleQuarantine({ onQuarantined: seen }, "s1", "invalid_scope")
    expect(seen).toHaveBeenCalledWith({ scheduleId: "s1", reason: "invalid_scope" })
    expect(() => reportScheduleQuarantine({}, "s1", "invalid_scope")).not.toThrow()
    expect(() => reportScheduleQuarantine({ onQuarantined: () => { throw new Error("down") } }, "s1", "invalid_scope")).not.toThrow()
  })
})
