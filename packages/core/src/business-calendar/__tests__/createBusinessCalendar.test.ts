import { describe, expect, it, vi } from "vitest"
import { createExecutionDeadline } from "../../operation/deadline"
import { createBusinessCalendar, validateWorkingWindows, type BusinessCalendarConfig, type BusinessCalendarData, type BusinessCalendarLoader, type BusinessCalendarPort } from ".."

const day = [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "17:00" }]
const office: BusinessCalendarData = {
  weekly: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day },
  holidays: ["2026-12-25", "2026-12-28"],
  specialDays: { "2026-12-24": [{ start: "09:00", end: "12:00" }], "2026-12-28": [{ start: "10:00", end: "11:00" }], "2026-12-31": "closed" },
}
const HOUR = 3_600_000
const at = (text: string): Date => new Date(text)
const main = { calendarKey: "main" }
const only = (weekly: BusinessCalendarData["weekly"], more: Partial<BusinessCalendarData> = {}) => createBusinessCalendar({ calendars: { main: { weekly, ...more } } })
const shown = (windows: readonly { start: Date; end: Date }[]): string[] => windows.map(({ start, end }) => `${start.toISOString().slice(0, 16)}/${end.toISOString().slice(0, 16)}`)
const invalid = (part: string) => expect.objectContaining({ code: "VALIDATION_ERROR", message: expect.stringContaining(part) })
const misconfigured = (part: string) => expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(part) })

describe("business days", () => {
  const calendar = createBusinessCalendar({ calendars: { main: office } })

  it("reads the week, then holidays, then special days, and special days win", async () => {
    const open = async (date: string) => calendar.isBusinessDay(at(`${date}T12:00:00Z`), main)
    expect(await open("2026-12-23")).toBe(true)
    expect(await open("2026-12-24")).toBe(true)
    expect(await open("2026-12-25")).toBe(false)
    expect(await open("2026-12-26")).toBe(false)
    expect(await open("2026-12-28")).toBe(true)
    expect(await open("2026-12-31")).toBe(false)
  })

  it("is a BusinessCalendarPort whose request shape is unchanged", async () => {
    const port: BusinessCalendarPort = calendar
    expect(await port.nextBusinessDay(at("2026-12-23T23:59:59.999Z"), { calendarKey: "main", timeZone: "UTC" })).toEqual(at("2026-12-24T00:00:00Z"))
    expect(Object.isFrozen(calendar)).toBe(true)
  })

  it("reads the date in the requested zone", async () => {
    // Friday evening in New York is already Saturday in UTC.
    const instant = at("2026-06-06T01:00:00Z")
    expect(await calendar.isBusinessDay(instant, main)).toBe(false)
    expect(await calendar.isBusinessDay(instant, { ...main, timeZone: "America/New_York" })).toBe(true)
    expect(await calendar.nextBusinessDay(instant, { ...main, timeZone: "America/New_York" })).toEqual(at("2026-06-08T04:00:00Z"))
  })

  it("counts business days forward and back, never the date itself", async () => {
    const from = at("2026-12-24T15:00:00Z")
    const add = async (days: number) => (await calendar.addBusinessDays(from, days, main)).toISOString().slice(0, 10)
    expect(await add(1)).toBe("2026-12-28")
    expect(await add(2)).toBe("2026-12-29")
    expect(await add(4)).toBe("2027-01-01")
    expect(await add(-1)).toBe("2026-12-23")
    expect(await add(-4)).toBe("2026-12-18")
    expect(await add(0)).toBe("2026-12-24")
    expect(await calendar.addBusinessDays(at("2026-12-26T15:00:00Z"), 0, main)).toEqual(at("2026-12-26T00:00:00Z"))
  })

  it("crosses more than one loaded range in both directions", async () => {
    const yearly = only({}, { specialDays: { "2024-02-29": day, "2026-01-05": day, "2028-01-10": day } })
    const from = at("2026-01-05T08:00:00Z")
    expect(await yearly.addBusinessDays(from, 1, main)).toEqual(at("2028-01-10T00:00:00Z"))
    expect(await yearly.addBusinessDays(from, -1, main)).toEqual(at("2024-02-29T00:00:00Z"))
  })

  it("searches exactly 3653 days and then refuses", async () => {
    const origin = Date.parse("2020-01-01")
    const dated = (offset: number) => only({}, { specialDays: { [new Date(origin + offset * 24 * HOUR).toISOString().slice(0, 10)]: day } })
    expect(await dated(3653).nextBusinessDay(new Date(origin), main)).toEqual(new Date(origin + 3653 * 24 * HOUR))
    expect(await dated(-3653).addBusinessDays(new Date(origin), -1, main)).toEqual(new Date(origin - 3653 * 24 * HOUR))
    await expect(dated(3654).nextBusinessDay(new Date(origin), main)).rejects.toThrow(misconfigured("the requested business day was not reached within 10 years"))
    await expect(dated(-3654).addBusinessDays(new Date(origin), -1, main)).rejects.toThrow(misconfigured("within 10 years"))
    await expect(only({}).nextBusinessDay(new Date(origin), main)).rejects.toThrow(misconfigured("Fix: give the calendar working days"))
  })

  it("ends a search at the first and last representable dates", async () => {
    await expect(only({}).nextBusinessDay(at("9999-12-31T00:00:00Z"), main)).rejects.toThrow(misconfigured("within 10 years"))
    await expect(only({}).addBusinessDays(at("0001-01-03T00:00:00Z"), -1, main)).rejects.toThrow(misconfigured("within 10 years"))
    expect(await only({ friday: day }).nextBusinessDay(at("9999-12-30T00:00:00Z"), main)).toEqual(at("9999-12-31T00:00:00Z"))
    expect(await only({ friday: day }).workingWindows(at("9999-12-31T00:00:00Z"), at("9999-12-31T10:00:00Z"), main)).toHaveLength(1)
  })

  it("refuses a day count that is not an integer", async () => {
    for (const days of [1.5, Number.NaN, Infinity, "1"]) await expect(calendar.addBusinessDays(at("2026-01-01"), days as number, main)).rejects.toThrow(invalid("The number of business days must be an integer"))
  })
})

describe("working time", () => {
  const calendar = createBusinessCalendar({ calendars: { main: office } })

  it("returns clipped, ordered windows with breaks between them", async () => {
    expect(shown(await calendar.workingWindows(at("2026-12-23T10:00:00Z"), at("2026-12-28T10:30:00Z"), main))).toEqual([
      "2026-12-23T10:00/2026-12-23T12:00", "2026-12-23T13:00/2026-12-23T17:00", "2026-12-24T09:00/2026-12-24T12:00", "2026-12-28T10:00/2026-12-28T10:30",
    ])
    expect(await calendar.workingWindows(at("2026-12-26T00:00:00Z"), at("2026-12-27T00:00:00Z"), main)).toEqual([])
  })

  it("treats every range as half-open", async () => {
    expect(await calendar.workingWindows(at("2026-12-23T12:00:00Z"), at("2026-12-23T13:00:00Z"), main)).toEqual([])
    const inside = async (time: string) => calendar.isWorkingTime(at(`2026-12-23T${time}Z`), main)
    expect(await inside("08:59:59.999")).toBe(false)
    expect(await inside("09:00:00.000")).toBe(true)
    expect(await inside("11:59:59.999")).toBe(true)
    expect(await inside("12:00:00.000")).toBe(false)
  })

  it("gives a night shift to the day it starts and merges windows that touch or overlap", async () => {
    const nights = only({ monday: [{ start: "22:00", end: "06:00" }], tuesday: [{ start: "06:00", end: "10:00" }, { start: "05:00", end: "07:00" }, { start: "14:00", end: "15:00" }], wednesday: [{ start: "12:00", end: "12:00" }] })
    expect(shown(await nights.workingWindows(at("2026-06-01T00:00:00Z"), at("2026-06-05T00:00:00Z"), main))).toEqual([
      "2026-06-01T22:00/2026-06-02T10:00", "2026-06-02T14:00/2026-06-02T15:00", "2026-06-03T12:00/2026-06-04T12:00",
    ])
    // Monday is a holiday: its night shift goes with it, also the part after midnight.
    const holiday = only({ monday: [{ start: "22:00", end: "06:00" }] }, { holidays: ["2026-06-01"] })
    expect(await holiday.isWorkingTime(at("2026-06-02T01:00:00Z"), main)).toBe(false)
    expect(await holiday.isWorkingTime(at("2026-06-09T01:00:00Z"), main)).toBe(true)
  })

  it("keeps a contained window from shortening the one around it", async () => {
    const calendar = only({ monday: [{ start: "09:00", end: "17:00" }, { start: "10:00", end: "11:00" }] })
    expect(await calendar.workingTimeBetween(at("2026-06-01T00:00:00Z"), at("2026-06-02T00:00:00Z"), main)).toBe(8 * HOUR)
  })

  it("accepts 24:00 as an end, so full days join without a seam", async () => {
    const always = only(Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((name) => [name, [{ start: "00:00", end: "24:00" }]])))
    expect(shown(await always.workingWindows(at("2026-06-01T00:00:00Z"), at("2026-06-08T00:00:00Z"), main))).toEqual(["2026-06-01T00:00/2026-06-08T00:00"])
    expect(await always.workingTimeBetween(at("2026-03-01T05:00:00Z"), at("2026-04-01T04:00:00Z"), { ...main, timeZone: "America/New_York" })).toBe(31 * 24 * HOUR - HOUR)
  })

  it("measures elapsed time, so a shift over a clock change is an hour shorter or longer", async () => {
    const nights = only({ saturday: [{ start: "22:00", end: "06:00" }] })
    const zone = { ...main, timeZone: "America/New_York" }
    const worked = async (from: string, to: string) => await nights.workingTimeBetween(at(from), at(to), zone) / HOUR
    expect(await worked("2026-02-28T12:00:00Z", "2026-03-01T18:00:00Z")).toBe(8)
    expect(await worked("2026-03-07T12:00:00Z", "2026-03-08T18:00:00Z")).toBe(7)
    expect(await worked("2026-10-31T12:00:00Z", "2026-11-01T18:00:00Z")).toBe(9)
  })

  it("moves a skipped local time forward and takes the wider reading of a repeated one", async () => {
    const early = only({ sunday: [{ start: "02:30", end: "04:00" }, { start: "02:10", end: "02:50" }] })
    const zone = { ...main, timeZone: "America/New_York" }
    expect(shown(await early.workingWindows(at("2026-03-08T00:00:00Z"), at("2026-03-09T00:00:00Z"), zone))).toEqual(["2026-03-08T07:00/2026-03-08T08:00"])
    const repeated = only({ sunday: [{ start: "01:00", end: "01:30" }] })
    expect(shown(await repeated.workingWindows(at("2026-11-01T00:00:00Z"), at("2026-11-02T00:00:00Z"), zone))).toEqual(["2026-11-01T05:00/2026-11-01T06:30"])
  })

  it("gives no hours to a date the zone left out", async () => {
    // Samoa went from Thursday 29 to Saturday 31 December 2011.
    const calendar = only({ thursday: [{ start: "20:00", end: "23:00" }], friday: [{ start: "22:00", end: "03:00" }], monday: day })
    const zone = { ...main, timeZone: "Pacific/Apia" }
    expect(shown(await calendar.workingWindows(at("2011-12-29T00:00:00Z"), at("2012-01-01T00:00:00Z"), zone))).toEqual(["2011-12-30T06:00/2011-12-30T09:00"])
    expect(await calendar.nextBusinessDay(at("2011-12-30T06:00:00Z"), zone)).toEqual(at("2012-01-01T10:00:00Z"))
  })

  it("adds working time over breaks, weekends and holidays", async () => {
    const add = async (from: string, milliseconds: number) => (await calendar.addWorkingTime(at(from), milliseconds, main)).toISOString()
    expect(await add("2026-12-23T16:00:00Z", 0)).toBe("2026-12-23T16:00:00.000Z")
    expect(await add("2026-12-26T16:00:00Z", 0)).toBe("2026-12-26T16:00:00.000Z")
    expect(await add("2026-12-23T16:00:00Z", HOUR)).toBe("2026-12-23T17:00:00.000Z")
    expect(await add("2026-12-23T16:00:00Z", HOUR + 1)).toBe("2026-12-24T09:00:00.001Z")
    expect(await add("2026-12-23T11:30:00Z", HOUR)).toBe("2026-12-23T13:30:00.000Z")
    expect(await add("2026-12-24T10:00:00Z", 3 * HOUR)).toBe("2026-12-28T11:00:00.000Z")
    // 52 weeks of 35 hours, over several loaded ranges.
    const plain = only({ monday: day, tuesday: day, wednesday: day, thursday: day, friday: day })
    expect(await plain.addWorkingTime(at("2026-06-01T00:00:00Z"), 52 * 35 * HOUR, main)).toEqual(at("2027-05-28T17:00:00Z"))
  })

  it("refuses working time that is not reached within ten years", async () => {
    await expect(only({}).addWorkingTime(at("2026-01-01T00:00:00Z"), 1, main)).rejects.toThrow(misconfigured("the requested working time was not reached within 10 years"))
    const dated = (date: string) => only({}, { specialDays: { [date]: [{ start: "00:00", end: "24:00" }] } })
    const origin = at("2020-01-01T00:00:00Z")
    expect(await dated("2029-12-31").addWorkingTime(origin, 24 * HOUR, main)).toEqual(at("2030-01-01T00:00:00Z"))
    await expect(dated("2029-12-31").addWorkingTime(origin, 24 * HOUR + 1, main)).rejects.toThrow(misconfigured("within 10 years"))
    await expect(dated("2030-01-01").addWorkingTime(origin, 1, main)).rejects.toThrow(misconfigured("within 10 years"))
  })

  it("refuses an amount that is not a whole number of milliseconds", async () => {
    for (const amount of [-1, 0.5, Number.NaN, Infinity, "5"]) await expect(calendar.addWorkingTime(at("2026-01-01"), amount as number, main)).rejects.toThrow(invalid("The working time to add"))
  })

  it("measures up to ten years and refuses a longer or reversed range", async () => {
    const from = at("2020-01-01T00:00:00Z")
    const limit = from.getTime() + 3653 * 24 * HOUR
    expect(await calendar.workingTimeBetween(from, from, main)).toBe(0)
    expect(await calendar.workingTimeBetween(from, new Date(limit), main)).toBeGreaterThan(18_000 * HOUR)
    expect((await calendar.workingWindows(from, new Date(limit), main)).length).toBeGreaterThan(5_000)
    await expect(calendar.workingTimeBetween(from, new Date(limit + 1), main)).rejects.toThrow(invalid("at most 10 years long"))
    await expect(calendar.workingTimeBetween(from, new Date(from.getTime() - 1), main)).rejects.toThrow(invalid("must not end before it starts"))
    await expect(calendar.workingWindows(from, from, main)).rejects.toThrow(invalid("must end after it starts"))
  })
})

describe("requests", () => {
  const calendar = createBusinessCalendar({ calendars: { main: office } })
  const calls = (date: Date, request: never) => [
    calendar.isBusinessDay(date, request), calendar.nextBusinessDay(date, request), calendar.addBusinessDays(date, 0, request), calendar.addBusinessDays(date, 1, request),
    calendar.workingWindows(date, date, request), calendar.addWorkingTime(date, 0, request), calendar.addWorkingTime(date, 1, request),
    calendar.workingTimeBetween(date, date, request), calendar.isWorkingTime(date, request),
  ]

  it("refuses an invalid Date everywhere", async () => {
    for (const date of [new Date(Number.NaN), "2026-01-01", 5, null]) for (const call of calls(date as Date, main as never)) await expect(call).rejects.toThrow(invalid("must be a valid Date"))
    await expect(calendar.workingTimeBetween(new Date(), new Date(Number.NaN), main)).rejects.toThrow(invalid("Working-time range end must be a valid Date"))
    await expect(calendar.workingTimeBetween(new Date(Number.NaN), new Date(), main)).rejects.toThrow(invalid("Working-time range start must be a valid Date"))
  })

  it("refuses a malformed key or time zone, and a year the calendar cannot write", async () => {
    const date = at("2026-01-01T00:00:00Z")
    for (const request of [undefined, null, "main", {}, { calendarKey: "" }, { calendarKey: 5 }, { calendarKey: "k".repeat(201) }]) {
      for (const call of calls(date, request as never)) await expect(call).rejects.toThrow(invalid("must have a calendarKey of 1 to 200 characters"))
    }
    for (const timeZone of ["", "Not/AZone", 5, null, "Z".repeat(65)]) {
      const request = { ...main, timeZone } as never
      if (timeZone === null) expect(await calendar.isBusinessDay(date, request)).toBe(true)
      else await expect(calendar.isBusinessDay(date, request)).rejects.toThrow(invalid("must be an IANA time zone name of at most 64 characters"))
    }
    for (const text of ["+010000-01-01T00:00:00Z", "0000-12-31T23:59:59Z", "-000043-01-01T00:00:00Z"]) await expect(calendar.isBusinessDay(at(text), main)).rejects.toThrow(invalid("within the years 1 to 9999"))
  })

  it("refuses an unknown calendar, also one named after an object property", async () => {
    const date = at("2026-01-01T00:00:00Z")
    for (const calendarKey of ["other", "constructor", "__proto__", "k".repeat(200)]) {
      await expect(calendar.isBusinessDay(date, { calendarKey })).rejects.toThrow(misconfigured("does not exist"))
      await expect(calendar.addWorkingTime(date, 0, { calendarKey })).rejects.toThrow(misconfigured("does not exist"))
      await expect(calendar.addBusinessDays(date, 0, { calendarKey })).rejects.toThrow(misconfigured("does not exist"))
      await expect(calendar.workingTimeBetween(date, date, { calendarKey })).rejects.toThrow(misconfigured("does not exist"))
    }
  })

  it("requires calendars", () => {
    for (const config of [undefined, {}, { calendars: null }, { calendars: "main" }]) expect(() => createBusinessCalendar(config as BusinessCalendarConfig)).toThrow(misconfigured("requires calendars"))
  })
})

describe("a loader", () => {
  it("is asked for the dates a call needs, inclusive, and its data is used", async () => {
    const loader = vi.fn<BusinessCalendarLoader>(async () => office)
    const calendar = createBusinessCalendar({ calendars: loader })
    expect(await calendar.isBusinessDay(at("2026-12-25T12:00:00Z"), main)).toBe(false)
    expect(loader.mock.lastCall!.slice(0, 2)).toEqual(["main", { from: "2026-12-25", to: "2026-12-25" }])
    await calendar.workingWindows(at("2026-12-20T00:00:00Z"), at("2026-12-23T12:00:00Z"), main)
    expect(loader.mock.lastCall![1]).toEqual({ from: "2026-12-18", to: "2026-12-24" })
    loader.mockClear()
    await calendar.nextBusinessDay(at("2026-12-24T12:00:00Z"), main)
    await calendar.addBusinessDays(at("2026-12-24T12:00:00Z"), -1, main)
    expect(loader.mock.calls.map(([, range]) => range)).toEqual([{ from: "2026-12-25", to: "2027-12-25" }, { from: "2025-12-23", to: "2026-12-23" }])
  })

  it("loads adjacent ranges in a long search, and each date once", async () => {
    const loader = vi.fn<BusinessCalendarLoader>(() => ({ weekly: {} }))
    const calendar = createBusinessCalendar({ calendars: loader })
    await expect(calendar.nextBusinessDay(at("2020-01-01T00:00:00Z"), main)).rejects.toThrow(misconfigured("within 10 years"))
    expect(loader).toHaveBeenCalledTimes(10)
    expect(loader.mock.calls.slice(0, 2).map(([, range]) => range)).toEqual([{ from: "2020-01-02", to: "2021-01-01" }, { from: "2021-01-02", to: "2022-01-02" }])
    expect(loader.mock.lastCall![1].to).toBe("2030-01-01")
    loader.mockClear()
    await expect(calendar.addWorkingTime(at("2020-01-10T00:00:00Z"), 1, main)).rejects.toThrow(misconfigured("within 10 years"))
    expect(loader.mock.calls[0]![1]).toEqual({ from: "2020-01-08", to: "2020-01-25" })
    expect(loader.mock.calls[1]![1]).toEqual({ from: "2020-01-22", to: "2020-02-22" })
    expect(loader).toHaveBeenCalledTimes(14)
  })

  it("has its data validated on every use", async () => {
    let data: unknown = office
    const calendar = createBusinessCalendar({ calendars: async () => data as BusinessCalendarData })
    expect(await calendar.isBusinessDay(at("2026-12-23T12:00:00Z"), main)).toBe(true)
    data = { weekly: { monday: [{ start: "9:00", end: "17:00" }] } }
    await expect(calendar.isBusinessDay(at("2026-12-23T12:00:00Z"), main)).rejects.toThrow(misconfigured("weekly.monday has a time that is not HH:MM"))
    for (data of [null, undefined]) await expect(calendar.isBusinessDay(at("2026-12-23T12:00:00Z"), main)).rejects.toThrow(misconfigured("does not exist"))
  })

  it("passes a loader failure on", async () => {
    const calendar = createBusinessCalendar({ calendars: async () => { throw new Error("database is down") } })
    await expect(calendar.isWorkingTime(at("2026-12-23T12:00:00Z"), main)).rejects.toThrow("database is down")
  })

  it("receives the caller's io, and is not called once that is cancelled or expired", async () => {
    const loader = vi.fn<BusinessCalendarLoader>(async () => ({ weekly: {} }))
    const calendar = createBusinessCalendar({ calendars: loader })
    const controller = new AbortController()
    const date = at("2026-01-01T00:00:00Z")
    await calendar.isBusinessDay(date, { ...main, io: { signal: controller.signal } })
    expect(loader.mock.lastCall![2]).toEqual({ signal: controller.signal })
    loader.mockImplementation(async () => { controller.abort(); return { weekly: {} } })
    loader.mockClear()
    await expect(calendar.nextBusinessDay(date, { ...main, io: { signal: controller.signal } })).rejects.toMatchObject({ code: "CANCELLED" })
    expect(loader).toHaveBeenCalledOnce()
    const deadline = createExecutionDeadline(new Date(0))
    await expect(createBusinessCalendar({ calendars: { main: office } }).isBusinessDay(date, { ...main, io: { deadline } })).rejects.toMatchObject({ code: "TIMEOUT" })
  })
})

describe("static data", () => {
  it("is copied when the calendar is created", async () => {
    const hours = [{ start: "09:00", end: "17:00" }]
    const holidays: string[] = []
    const calendar = only({ monday: hours }, { holidays })
    holidays.push("2026-06-01")
    hours[0]!.start = "16:00"
    expect(await calendar.workingTimeBetween(at("2026-06-01T00:00:00Z"), at("2026-06-02T00:00:00Z"), main)).toBe(8 * HOUR)
  })

  it.each<[string, unknown, string]>([
    ["no object", null, "the calendar must be an object"],
    ["a list", [], "the calendar must be an object"],
    ["no week", {}, "weekly must be an object"],
    ["an unknown field", { weekly: {}, holiday: [] }, "the calendar has the unknown field \"holiday\""],
    ["an unknown weekday", { weekly: { mon: [] } }, "weekly has the unknown field \"mon\""],
    ["hours that are no list", { weekly: { monday: "09:00-17:00" } }, "weekly.monday must be a list of at most 24"],
    ["too many hours", { weekly: { monday: Array(25).fill({ start: "09:00", end: "10:00" }) } }, "weekly.monday must be a list of at most 24"],
    ["an hour that is no object", { weekly: { monday: [null] } }, "each entry of weekly.monday must be an object"],
    ["a sparse list", { weekly: { monday: Array(1) } }, "each entry of weekly.monday must be an object"],
    ["an unknown hour field", { weekly: { monday: [{ start: "09:00", end: "10:00", break: 5 }] } }, "each entry of weekly.monday has the unknown field \"break\""],
    ["24:00 as a start", { weekly: { monday: [{ start: "24:00", end: "10:00" }] } }, "weekly.monday has a time"],
    ["an hour past 24:00", { weekly: { monday: [{ start: "09:00", end: "24:01" }] } }, "weekly.monday has a time"],
    ["a minute past 59", { weekly: { monday: [{ start: "09:60", end: "10:00" }] } }, "weekly.monday has a time"],
    ["seconds", { weekly: { monday: [{ start: "09:00:00", end: "10:00" }] } }, "weekly.monday has a time"],
    ["a leading space", { weekly: { monday: [{ start: " 09:00", end: "10:00" }] } }, "weekly.monday has a time"],
    ["a time in a list", { weekly: { monday: [{ start: ["09:00"], end: "10:00" }] } }, "weekly.monday has a time"],
    ["holidays that are no list", { weekly: {}, holidays: "2026-12-25" }, "holidays must be a list of at most 10000 dates"],
    ["too many holidays", { weekly: {}, holidays: Array(10_001).fill("2026-12-25") }, "holidays must be a list of at most 10000 dates"],
    ["an impossible holiday", { weekly: {}, holidays: ["2026-02-30"] }, "holidays has an entry that is not a real calendar date"],
    ["a Date as a holiday", { weekly: {}, holidays: [new Date(0)] }, "holidays has an entry that is not a real calendar date"],
    ["special days in a list", { weekly: {}, specialDays: [] }, "specialDays must be an object"],
    ["an impossible special day", { weekly: {}, specialDays: { "2026-13-01": "closed" } }, "specialDays has an entry that is not a real calendar date"],
    ["another word for closed", { weekly: {}, specialDays: { "2026-12-31": "open" } }, "specialDays[\"2026-12-31\"] must be a list of at most 24"],
    ["too many special days", { weekly: {}, specialDays: Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [`d${index}`, "closed"])) }, "specialDays must have at most 10000 dates"],
  ])("refuses %s", (_name, data, message) => {
    let thrown: unknown
    try { createBusinessCalendar({ calendars: { "my \"calendar\"": data as BusinessCalendarData } }) } catch (error) { thrown = error }
    expect(thrown).toEqual(misconfigured(`Business calendar "my \\"calendar\\"" is invalid: ${message}`))
    expect((thrown as { remedy?: string }).remedy).toMatch(/\S+ \S+/)
  })

  it("accepts the largest lists, an empty weekday and every minute of the day", async () => {
    const dates = Array.from({ length: 10_000 }, (_, index) => new Date(index * 24 * HOUR).toISOString().slice(0, 10))
    const calendar = only({ monday: [], tuesday: Array.from({ length: 24 }, () => ({ start: "00:00", end: "23:59" })) }, { holidays: dates, specialDays: Object.fromEntries(dates.map((date) => [date, "closed"])) })
    expect(await calendar.isBusinessDay(at("2026-06-01T00:00:00Z"), main)).toBe(false)
    expect(await calendar.workingTimeBetween(at("2026-06-02T00:00:00Z"), at("2026-06-03T00:00:00Z"), main)).toBe(24 * HOUR - 60_000)
  })
})

describe("validateWorkingWindows", () => {
  it("copies a list of any length", () => {
    const windows = Array.from({ length: 5_000 }, (_, index) => ({ start: new Date(index * 2), end: new Date(index * 2 + 1) }))
    expect(validateWorkingWindows(new Date(0), new Date(10_000), windows)).toHaveLength(5_000)
  })
})
