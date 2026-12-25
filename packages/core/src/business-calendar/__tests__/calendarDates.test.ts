import { describe, expect, it } from "vitest"
import { addCalendarDays, calendarDateOf, startOfCalendarDate } from ".."
import { ZoneClock } from "../calendarDates"

const invalid = (part: string) => expect.objectContaining({ code: "VALIDATION_ERROR", message: expect.stringContaining(part) })

describe("calendarDateOf", () => {
  it("is the date on the zone's clock, UTC by default", () => {
    const instant = new Date("2026-03-01T02:00:00.500Z")
    expect(calendarDateOf(instant)).toBe("2026-03-01")
    expect(calendarDateOf(instant, "America/New_York")).toBe("2026-02-28")
    expect(calendarDateOf(new Date("1969-12-31T23:59:59.999Z"), "Europe/Paris")).toBe("1970-01-01")
    expect(calendarDateOf(new Date("1969-12-31T22:59:59.999Z"), "Europe/Paris")).toBe("1969-12-31")
    expect(calendarDateOf(new Date("0001-01-01T00:00:00Z"))).toBe("0001-01-01")
    expect(calendarDateOf(new Date("9999-12-31T23:59:59.999Z"))).toBe("9999-12-31")
  })
  it("refuses an instant outside the years 1 to 9999 in that zone, and an invalid one", () => {
    const newYear = new Date("0001-01-01T00:00:00Z")
    expect(calendarDateOf(newYear, "Asia/Tokyo")).toBe("0001-01-01")
    expect(() => calendarDateOf(newYear, "America/New_York")).toThrow(invalid("within the years 1 to 9999"))
    expect(() => calendarDateOf(new Date("9999-12-31T23:00:00Z"), "Asia/Tokyo")).toThrow(invalid("within the years 1 to 9999"))
    expect(() => calendarDateOf(new Date(Number.NaN))).toThrow(invalid("Calendar instant must be a valid Date"))
    expect(() => calendarDateOf(new Date(), "Not/AZone")).toThrow(invalid("IANA time zone name"))
  })
})

describe("startOfCalendarDate", () => {
  it.each([
    ["2026-03-08", undefined, "2026-03-08T00:00:00.000Z"],
    ["2026-03-08", "America/New_York", "2026-03-08T05:00:00.000Z"],
    ["2026-03-09", "America/New_York", "2026-03-09T04:00:00.000Z"],
    ["2026-06-01", "Asia/Kolkata", "2026-05-31T18:30:00.000Z"],
    // Midnight is skipped: the date starts at 01:00.
    ["2017-10-15", "America/Sao_Paulo", "2017-10-15T03:00:00.000Z"],
    // Midnight is shown twice: the date starts at the first.
    ["2006-10-29", "America/St_Johns", "2006-10-29T02:30:00.000Z"],
    // The date does not exist: it starts where the next one does.
    ["2011-12-30", "Pacific/Apia", "2011-12-30T10:00:00.000Z"],
    ["2011-12-31", "Pacific/Apia", "2011-12-30T10:00:00.000Z"],
    // An offset with seconds (local mean time).
    ["1850-01-01", "America/New_York", "1850-01-01T04:56:02.000Z"],
    ["0001-01-01", "Europe/Paris", "0000-12-31T23:50:39.000Z"],
  ])("%s in %s", (date, zone, instant) => {
    expect(startOfCalendarDate(date, zone).toISOString()).toBe(instant)
  })
  it("refuses text that is not a real date", () => {
    for (const date of ["2026-02-29", "2026-2-1", "2026-00-10", "2026-01-00", "0000-01-01", " 2026-01-01", "2026-01-01T00:00:00Z", "", 5, null, new Date()]) expect(() => startOfCalendarDate(date as string)).toThrow(invalid("written as YYYY-MM-DD"))
    expect(() => startOfCalendarDate("2026-01-01", 5 as never)).toThrow(invalid("IANA time zone name"))
  })
})

describe("addCalendarDays", () => {
  it("moves over months, leap days and years in both directions", () => {
    expect(addCalendarDays("2024-02-28", 1)).toBe("2024-02-29")
    expect(addCalendarDays("2026-02-28", 1)).toBe("2026-03-01")
    expect(addCalendarDays("2026-01-01", -1)).toBe("2025-12-31")
    expect(addCalendarDays("0099-12-31", 1)).toBe("0100-01-01")
    expect(addCalendarDays("2026-01-01", 0)).toBe("2026-01-01")
  })
  it("refuses a bad date, a bad count and a result it cannot write", () => {
    expect(() => addCalendarDays("2026-02-30", 1)).toThrow(invalid("real date"))
    for (const days of [0.5, Number.NaN, "1"]) expect(() => addCalendarDays("2026-01-01", days as number)).toThrow(invalid("must be an integer"))
    expect(() => addCalendarDays("9999-12-31", 1)).toThrow(invalid("within the years 1 to 9999"))
    expect(() => addCalendarDays("0001-01-01", -1)).toThrow(invalid("within the years 1 to 9999"))
    expect(addCalendarDays("0001-01-01", 3_652_058)).toBe("9999-12-31")
  })
})

describe("ZoneClock", () => {
  it("moves a skipped time to the exact first instant after the gap", () => {
    const local = Date.UTC(2026, 9, 4, 2, 10)
    expect(new Date(new ZoneClock("Australia/Lord_Howe").instantAt(local, "start")).toISOString()).toBe("2026-10-03T15:30:00.000Z")
    expect(new Date(new ZoneClock("Australia/Lord_Howe").instantAt(local, "end")).toISOString()).toBe("2026-10-03T15:30:00.000Z")
  })
  it("reads milliseconds, also before 1970", () => {
    expect(new ZoneClock("Asia/Kolkata").localMsAt(-1)).toBe(19_800_000 - 1)
    expect(new ZoneClock("Asia/Kolkata").localMsAt(1_234)).toBe(19_800_000 + 1_234)
  })
})
