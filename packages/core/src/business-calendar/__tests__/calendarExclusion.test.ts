import { describe, expect, it } from "vitest"
import { createBusinessCalendar, createCalendarExclusionProvider, type BusinessCalendarPort } from ".."

const hours = [{ start: "09:00", end: "17:00" }]
const calendar = createBusinessCalendar({ calendars: { office: { weekly: { monday: hours, tuesday: hours, wednesday: hours, thursday: hours, friday: hours }, holidays: ["2026-08-05"] } } })
const at = (text: string): Date => new Date(text)

describe("createCalendarExclusionProvider", () => {
  it("excludes dates without hours, in UTC by default", async () => {
    const provider = createCalendarExclusionProvider(calendar)
    expect(await provider.isExcluded("office", at("2026-08-04T03:00:00Z"))).toBe(false)
    expect(await provider.isExcluded("office", at("2026-08-05T10:00:00Z"))).toBe(true)
    expect(await provider.isExcluded("office", at("2026-08-08T01:00:00Z"))).toBe(true)
    expect(await createCalendarExclusionProvider(calendar, { timeZone: "America/New_York" }).isExcluded("office", at("2026-08-08T01:00:00Z"))).toBe(false)
  })

  it("can exclude everything outside the working hours", async () => {
    const provider = createCalendarExclusionProvider(calendar, { exclude: "non-working-time" })
    expect(await provider.isExcluded("office", at("2026-08-04T08:59:59.999Z"))).toBe(true)
    expect(await provider.isExcluded("office", at("2026-08-04T09:00:00Z"))).toBe(false)
    expect(await provider.isExcluded("office", at("2026-08-04T17:00:00Z"))).toBe(true)
  })

  it("works over any port and passes its failure on", async () => {
    const port: BusinessCalendarPort = { isBusinessDay: async () => { throw new Error("calendar is down") }, nextBusinessDay: async (date) => date, workingWindows: async () => [] }
    await expect(createCalendarExclusionProvider(port).isExcluded("office", new Date())).rejects.toThrow("calendar is down")
    expect(await createCalendarExclusionProvider(port, { exclude: "non-working-time" }).isExcluded("office", new Date())).toBe(true)
    await expect(createCalendarExclusionProvider(calendar).isExcluded("other", new Date())).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
  })

  it("refuses an unknown rule", () => {
    expect(() => createCalendarExclusionProvider(calendar, { exclude: "weekends" as never })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("exclude must be non-business-days or non-working-time") }))
  })
})
