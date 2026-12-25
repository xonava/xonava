import { afterEach, describe, expect, it, vi } from "vitest"
import { instantsOfLocalTime, utcMs, zonedFields, zonedFormatter } from "../zonedTime"

afterEach(() => vi.restoreAllMocks())

describe("zoned time", () => {
  it("reads every field of a zone's clock", () => {
    expect(zonedFields(new Date("2026-03-01T04:05:06Z"), "America/New_York")).toEqual({ era: "AD", year: 2026, month: 2, day: 28, hour: 23, minute: 5, second: 6, weekday: 6 })
    expect(zonedFields(new Date("2026-03-01T00:00:00Z"), "UTC")).toMatchObject({ hour: 0, weekday: 0 })
    expect(zonedFields(new Date("-000043-01-01T00:00:00Z"), "UTC")).toMatchObject({ era: "BC", year: 44 })
    expect([2, 3, 4, 5, 6].map((day) => zonedFields(new Date(Date.UTC(2026, 2, day)), "UTC").weekday)).toEqual([1, 2, 3, 4, 5])
  })

  it("keeps years 0 to 99 and carries overflow", () => {
    expect(new Date(utcMs(50, 0)).toISOString()).toBe("0050-01-01T00:00:00.000Z")
    expect(new Date(utcMs(2026, 12, 1, 24, 60, 61)).toISOString()).toBe("2027-01-02T01:01:01.000Z")
  })

  it("lists each instant that shows a local time, earliest first", () => {
    // An invented clock that goes from offset 60 to offset 0 at instant 1000.
    const clock = (instant: number): number => instant < 1000 ? instant + 60 : instant
    expect(instantsOfLocalTime(1030, new Set([0, 60]), clock)).toEqual([970, 1030])
    expect(instantsOfLocalTime(1100, new Set([0, 60]), clock)).toEqual([1100])
    const gap = (instant: number): number => instant < 1000 ? instant : instant + 60
    expect(instantsOfLocalTime(1030, new Set([0, 60]), gap)).toEqual([])
  })

  it("keeps one formatter per zone and drops the oldest beyond 256", () => {
    const zones = Intl.supportedValuesOf("timeZone").filter((zone) => zone !== "America/New_York" && zone !== "UTC").slice(0, 300)
    for (const zone of zones) zonedFormatter(zone)
    const Original = Intl.DateTimeFormat
    const built: unknown[] = []
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale?: string | string[], options?: Intl.DateTimeFormatOptions) { built.push(options?.timeZone); return new Original(locale, options) } as never)
    zonedFormatter(zones[299]!)
    zonedFormatter(zones[44]!)
    expect(built).toEqual([])
    zonedFormatter(zones[43]!)
    zonedFormatter(zones[43]!)
    expect(built).toEqual([zones[43]])
    expect(() => zonedFormatter("Not/AZone")).toThrow(RangeError)
  })
})
