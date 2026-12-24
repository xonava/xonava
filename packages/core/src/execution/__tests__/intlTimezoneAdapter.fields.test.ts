import { describe, expect, it } from "vitest"
import { createIntlCronTimezoneAdapter } from "../scheduleCalculator"

describe("createIntlCronTimezoneAdapter", () => {
  const adapter = createIntlCronTimezoneAdapter()
  const local = { year: 2026, month: 2, day: 28, hour: 9, minute: 30, dayOfWeek: 6 }

  it("never carries fields that name no time over into another day", () => {
    expect(adapter.localToUtc(local, "America/New_York")).toEqual(new Date("2026-02-28T14:30:00Z"))
    for (const fields of [{ day: 30 }, { month: 13 }, { hour: 24 }, { minute: 60 }]) {
      expect(adapter.localToUtc({ ...local, ...fields }, "America/New_York").getTime()).toBeNaN()
      expect(() => adapter.localToUtc({ ...local, ...fields }, "America/New_York", "reject")).toThrow("Local time does not exist in America/New_York")
    }
  })

  it("blames the zone only for an unknown zone", () => {
    expect(() => adapter.toLocalDateTimeParts(new Date(0), "Not/AZone")).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR", message: "Invalid timezone: Not/AZone" }))
    expect(() => adapter.toLocalDateTimeParts(new Date(Number.NaN), "UTC")).toThrow(RangeError)
  })
})
