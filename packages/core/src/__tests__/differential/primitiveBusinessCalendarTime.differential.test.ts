import { describe, expect, it } from "vitest"
import { forAllAsync, type Rng } from "./harness"
import {
  calendarDateOf, createBusinessCalendar, startOfCalendarDate, validateWorkingWindows,
  type BusinessCalendarData, type CalendarWeekday, type WorkingHours,
} from "../../business-calendar"

/**
 * `createBusinessCalendar` against an oracle that knows no offsets, gaps or overlaps: it reads the zone's clock at every
 * minute of a period around a clock change and finds each shift's first and last minute by scanning that list.
 */

const MINUTE = 60_000
const DAY = 86_400_000
const WEEKDAYS: readonly CalendarWeekday[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]

/** Zone and the date its period is centred on. */
const PERIODS: ReadonlyArray<readonly [string, string]> = [
  ["UTC", "2026-03-08"],
  ["America/New_York", "2026-03-08"], ["America/New_York", "2026-11-01"],
  ["Europe/London", "2026-03-29"], ["Europe/London", "2026-10-25"],
  ["Asia/Kolkata", "2026-06-15"],
  ["Australia/Lord_Howe", "2026-10-04"], ["Australia/Lord_Howe", "2026-04-05"],
  ["America/Sao_Paulo", "2017-10-15"], ["America/Sao_Paulo", "2017-02-19"],
  ["Pacific/Apia", "2011-12-30"],
  // 00:01 back to 23:01 of the day before: a date shows again after the next one has begun.
  ["America/St_Johns", "2006-10-29"],
]
const HALF_PERIOD = 7 * DAY

interface Minutes { readonly from: number; readonly local: readonly string[]; readonly dates: readonly string[] }
const periods = new Map<string, Minutes>()
function minutesOf(zone: string, centre: string): Minutes {
  const key = `${zone} ${centre}`
  let minutes = periods.get(key)
  if (minutes === undefined) {
    // sv-SE writes "2026-03-08 01:59", which sorts as time does.
    const format = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    const from = Date.parse(`${centre}T00:00:00Z`) - HALF_PERIOD
    const local = Array.from({ length: (2 * HALF_PERIOD) / MINUTE }, (_, index) => format.format(new Date(from + index * MINUTE)))
    minutes = { from, local, dates: [...new Set(local.map((text) => text.slice(0, 10)))].sort() }
    periods.set(key, minutes)
  }
  return minutes
}

const dateAfter = (date: string): string => new Date(Date.parse(date) + DAY).toISOString().slice(0, 10)

function oracleHours(data: BusinessCalendarData, date: string): readonly WorkingHours[] {
  const special = data.specialDays?.[date]
  if (special !== undefined) return special === "closed" ? [] : special
  if (data.holidays?.includes(date)) return []
  return data.weekly[WEEKDAYS[new Date(date).getUTCDay()]!] ?? []
}

/** One flag per minute of the period: is it working time? The outermost dates, whose shifts leave the period, are not judged. */
function oracleWorking(data: BusinessCalendarData, { local, dates }: Minutes): boolean[] {
  const working = local.map(() => false)
  for (const date of dates.slice(1, -2)) {
    for (const { start, end } of oracleHours(data, date)) {
      const from = `${date} ${start}`
      const to = end === "24:00" ? `${dateAfter(date)} 00:00` : `${end <= start ? dateAfter(date) : date} ${end}`
      const first = local.findIndex((text) => text >= from)
      const shown = local.lastIndexOf(to)
      const last = shown >= 0 ? shown : local.findIndex((text) => text > to)
      for (let minute = first; minute < last; minute++) working[minute] = true
    }
  }
  return working
}

interface Case { readonly zone: string; readonly centre: string; readonly data: BusinessCalendarData; readonly from: number; readonly to: number; readonly amount: number; readonly days: number }

function generate(rng: Rng): Case {
  const [zone, centre] = rng.pick(PERIODS)
  const time = (): string => {
    // Mostly around midnight and the small hours, where clocks change.
    const minutes = rng.bool(0.6) ? rng.int(14) * 15 : rng.bool(0.3) ? 1440 - 15 * (1 + rng.int(8)) : rng.int(1440)
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
  }
  const hours = (): WorkingHours[] => Array.from({ length: 1 + rng.int(3) }, () => ({ start: time(), end: rng.bool(0.15) ? "24:00" : time() }))
  const near = (): string => new Date(Date.parse(centre) + (rng.int(7) - 3) * DAY).toISOString().slice(0, 10)
  const weekly = Object.fromEntries(rng.subset(WEEKDAYS, 0.7).map((weekday) => [weekday, hours()]))
  const data: BusinessCalendarData = {
    // At least one weekday always has ordinary hours, so that every search ends.
    weekly: { ...weekly, wednesday: [...(weekly.wednesday ?? []), { start: "10:00", end: "15:00" }] },
    ...(rng.bool() ? { holidays: Array.from({ length: rng.int(3) }, near) } : {}),
    ...(rng.bool() ? { specialDays: Object.fromEntries(Array.from({ length: rng.int(3) }, () => [near(), rng.bool(0.4) ? "closed" as const : hours()])) } : {}),
  }
  const middle = Date.parse(`${centre}T00:00:00Z`)
  const from = middle + (rng.int(5 * 1440) - 3 * 1440) * MINUTE
  return { zone, centre, data, from, to: from + (1 + rng.int(2 * 1440)) * MINUTE, amount: 1 + rng.int(900) * MINUTE + rng.int(3), days: 1 + rng.int(3) }
}

describe("business calendar over application data", () => {
  it("windows, working time and business days ≡ a minute-by-minute reading of the zone's clock", async () => {
    await forAllAsync("business calendar versus minute oracle", generate, async ({ zone, centre, data, from, to, amount, days }) => {
      const minutes = minutesOf(zone, centre)
      const working = oracleWorking(data, minutes)
      const at = (instant: number): number => Math.floor((instant - minutes.from) / MINUTE)
      const calendar = createBusinessCalendar({ calendars: { main: data } })
      const request = { calendarKey: "main", timeZone: zone }

      const expected: Array<[number, number]> = []
      for (let minute = at(from); minute < at(to); minute++) {
        if (!working[minute]) continue
        const last = expected[expected.length - 1]
        const start = minutes.from + minute * MINUTE
        if (last !== undefined && last[1] === start) last[1] = start + MINUTE
        else expected.push([start, start + MINUTE])
      }
      const windows = await calendar.workingWindows(new Date(from), new Date(to), request)
      expect(windows.map((window) => [window.start.getTime(), window.end.getTime()])).toEqual(expected)
      expect(() => validateWorkingWindows(new Date(from), new Date(to), windows)).not.toThrow()
      for (let index = 1; index < windows.length; index++) expect(windows[index]!.start.getTime()).toBeGreaterThan(windows[index - 1]!.end.getTime())
      expect(await calendar.workingTimeBetween(new Date(from), new Date(to), request)).toBe(expected.reduce((sum, [start, end]) => sum + end - start, 0))
      expect(await calendar.isWorkingTime(new Date(from), request)).toBe(working[at(from)])
      expect(await calendar.isWorkingTime(new Date(to), request)).toBe(working[at(to)])

      // Dates: walk the dates the clock really showed.
      const date = minutes.local[at(from)]!.slice(0, 10)
      const position = minutes.dates.indexOf(date)
      const startOf = (day: string): number => minutes.from + minutes.local.findIndex((text) => text.slice(0, 10) === day) * MINUTE
      const open = (day: string): boolean => oracleHours(data, day).length > 0
      expect(calendarDateOf(new Date(from), zone)).toBe(date)
      expect(startOfCalendarDate(date, zone).getTime()).toBe(startOf(date))
      expect(await calendar.isBusinessDay(new Date(from), request)).toBe(open(date))
      const later = minutes.dates.slice(position + 1, -1).filter(open)
      if (later.length > 0) expect((await calendar.nextBusinessDay(new Date(from), request)).getTime()).toBe(startOf(later[0]!))
      if (later.length >= days) expect((await calendar.addBusinessDays(new Date(from), days, request)).getTime()).toBe(startOf(later[days - 1]!))
      const earlier = minutes.dates.slice(1, position).reverse().filter(open)
      if (earlier.length >= days) expect((await calendar.addBusinessDays(new Date(from), -days, request)).getTime()).toBe(startOf(earlier[days - 1]!))

      // Adding working time undoes measuring it, and stops at the earliest instant that has enough.
      const due = await calendar.addWorkingTime(new Date(from), amount, request)
      expect(await calendar.workingTimeBetween(new Date(from), due, request)).toBe(amount)
      expect(await calendar.workingTimeBetween(new Date(from), new Date(due.getTime() - 1), request)).toBe(amount - 1)
      const measured = await calendar.workingTimeBetween(new Date(from), new Date(to), request)
      expect((await calendar.addWorkingTime(new Date(from), measured, request)).getTime()).toBeLessThanOrEqual(to)
    }, { runs: 500, describe: (value) => JSON.stringify({ ...value, from: new Date(value.from), to: new Date(value.to) }) })
  }, 60_000)
})
