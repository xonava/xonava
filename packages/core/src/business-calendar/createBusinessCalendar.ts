import { ConfigurationError, ValidationError } from "../domain/errors"
import { systemClock } from "../kernel/clock"
import type { IoContext } from "../operation/deadline"
import { guardIo } from "../operation/ioGuard"
import { validateWorkingWindows, type BusinessCalendarPort, type WorkingWindow } from "./businessCalendar"
import { compileCalendar, type BusinessCalendarData, type CompiledCalendar } from "./calendarData"
import { DAY_MS, ZoneClock, formatCalendarDate, isRepresentableDay, requireInstant } from "./calendarDates"

/** Which calendar to use and whose clock to read. A `BusinessCalendarRequest` is one of these. */
export interface BusinessCalendarOptions {
  readonly calendarKey: string
  /** An IANA time zone name; default `UTC`. */
  readonly timeZone?: string
  /** The caller's signal and deadline: a cancelled or expired call fails before the calendar is loaded, and the loader receives it. */
  readonly io?: IoContext
}

/** The dates a call needs, both inclusive (`YYYY-MM-DD`). */
export interface CalendarDateRange { readonly from: string; readonly to: string }

/**
 * Loads one calendar, for example from the application's database. It must return every holiday and special day within
 * `range` (others are ignored) and `undefined` or `null` for a key it does not know. A long search asks for several ranges.
 */
export type BusinessCalendarLoader = (calendarKey: string, range: CalendarDateRange, io?: IoContext) => Promise<BusinessCalendarData | null | undefined> | BusinessCalendarData | null | undefined

export interface BusinessCalendarConfig {
  /** The calendars by key, or a loader. */
  readonly calendars: Readonly<Record<string, BusinessCalendarData>> | BusinessCalendarLoader
}

export interface BusinessCalendar extends BusinessCalendarPort {
  /** Whether the local date of `date` has working hours. */
  isBusinessDay(date: Date, options: BusinessCalendarOptions): Promise<boolean>
  /** The start of the first business day after the local date of `date`. */
  nextBusinessDay(date: Date, options: BusinessCalendarOptions): Promise<Date>
  /** The working time within `[from, to)`: ordered windows that neither overlap nor touch. */
  workingWindows(from: Date, to: Date, options: BusinessCalendarOptions): Promise<readonly WorkingWindow[]>
  /**
   * The start of the business day `days` business days after the local date of `date`, or before it when negative. The date
   * itself is never counted, so `1` is `nextBusinessDay`; `0` is the start of the date itself, business day or not.
   */
  addBusinessDays(date: Date, days: number, options: BusinessCalendarOptions): Promise<Date>
  /** The earliest instant by which `milliseconds` of working time have passed since `from`; `0` is `from` itself. */
  addWorkingTime(from: Date, milliseconds: number, options: BusinessCalendarOptions): Promise<Date>
  /** The milliseconds of working time within `[from, to)`. */
  workingTimeBetween(from: Date, to: Date, options: BusinessCalendarOptions): Promise<number>
  /** Whether `instant` lies in working time. The end of a window does not. */
  isWorkingTime(instant: Date, options: BusinessCalendarOptions): Promise<boolean>
}

interface Interval { readonly start: number; readonly end: number }
type CalendarSource = (calendarKey: string, firstDay: number, lastDay: number, io: IoContext | undefined) => Promise<CompiledCalendar>

/** Ten years, with their leap days: the longest range and the furthest search. */
const MAX_SEARCH_DAYS = 3_653
const MAX_STEP_DAYS = 366
const FIRST_STEP_DAYS = 14
const MAX_KEY_LENGTH = 200
const MINUTE_MS = 60_000

function unknownCalendar(): ConfigurationError {
  return new ConfigurationError("The requested business calendar does not exist: no data is defined for its calendarKey. Fix: add the calendar to createBusinessCalendar({ calendars }), or make the loader return it.")
}

function createSource(calendars: BusinessCalendarConfig["calendars"] | undefined): CalendarSource {
  let find: (calendarKey: string, range: CalendarDateRange, io?: IoContext) => Promise<CompiledCalendar | undefined>
  if (typeof calendars === "function") {
    find = async (calendarKey, range, io) => {
      const data = await calendars(calendarKey, range, io)
      return data === undefined || data === null ? undefined : compileCalendar(calendarKey, data)
    }
  } else {
    if (typeof calendars !== "object" || calendars === null) throw new ConfigurationError("createBusinessCalendar requires calendars: an object of calendars by key, or a loader function. Fix: pass { calendars: { main: { weekly: { ... } } } }.")
    const compiled = new Map(Object.entries(calendars).map(([key, data]) => [key, compileCalendar(key, data)]))
    find = async (calendarKey) => compiled.get(calendarKey)
  }
  const port = { find }
  return async (calendarKey, firstDay, lastDay, io) => {
    const range = Object.freeze({ from: formatCalendarDate(firstDay), to: formatCalendarDate(lastDay) })
    const calendar = await guardIo(port, { find: 2 }, { clock: systemClock }).find(calendarKey, range, io)
    if (calendar === undefined) throw unknownCalendar()
    return calendar
  }
}

/** One call's view: the calendar's source, the caller's `io` and the zone's clock with the offsets it has read. */
class CalendarView {
  readonly #source: CalendarSource
  readonly #options: BusinessCalendarOptions
  readonly clock: ZoneClock

  constructor(source: CalendarSource, options: BusinessCalendarOptions) {
    if (typeof options !== "object" || options === null || typeof options.calendarKey !== "string" || options.calendarKey === "" || options.calendarKey.length > MAX_KEY_LENGTH) {
      throw new ValidationError(`A business-calendar request must have a calendarKey of 1 to ${MAX_KEY_LENGTH} characters.`)
    }
    this.#source = source
    this.#options = options
    this.clock = new ZoneClock(options.timeZone ?? "UTC")
  }

  load(firstDay: number, lastDay: number): Promise<CompiledCalendar> {
    return this.#source(this.#options.calendarKey, firstDay, lastDay, this.#options.io)
  }

  /** The working time within `[from, to)`, ordered, with windows that touch or overlap merged. */
  async intervals(from: number, to: number): Promise<readonly Interval[]> {
    // A night shift reaches into the next date, and a clock set back over midnight shows a date again after the next one has
    // begun: two dates before and one after cover both.
    const days = daysBetween(this.clock.dayAt(from) - 2, this.clock.dayAt(to) + 1)
    const calendar = await this.load(days[0]!, days[days.length - 1]!)
    const found: Interval[] = []
    for (const day of days) {
      const hours = calendar.hoursOn(day)
      if (hours.length === 0 || !this.clock.hasDay(day)) continue
      for (const entry of hours) {
        const start = Math.max(from, this.clock.instantAt(day * DAY_MS + entry.start * MINUTE_MS, "start"))
        const end = Math.min(to, this.clock.instantAt(day * DAY_MS + entry.end * MINUTE_MS, "end"))
        if (start < end) found.push({ start, end })
      }
    }
    return merge(found)
  }
}

function daysBetween(first: number, last: number): number[] {
  const days: number[] = []
  for (let day = first; day <= last; day++) if (isRepresentableDay(day)) days.push(day)
  return days
}

function merge(intervals: Interval[]): readonly Interval[] {
  const merged: Interval[] = []
  for (const interval of intervals.sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1]
    if (last !== undefined && interval.start <= last.end) merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, interval.end) }
    else merged.push(interval)
  }
  return merged
}

function requireRange(from: Date, to: Date): Interval {
  const range = { start: requireInstant(from, "Working-time range start"), end: requireInstant(to, "Working-time range end") }
  if (range.start > range.end) throw new ValidationError("A working-time range must not end before it starts.")
  if (range.end - range.start > MAX_SEARCH_DAYS * DAY_MS) throw new ValidationError("A working-time range must be at most 10 years long.")
  return range
}

function searchExhausted(what: string): ConfigurationError {
  return new ConfigurationError(`The business calendar has too little working time: ${what} was not reached within 10 years. Fix: give the calendar working days, or ask for less.`)
}

/** The start of the `count`-th business day from `date`, forward (`step` 1) or back (`step` -1). */
async function businessDayFrom(view: CalendarView, date: Date, count: number, step: 1 | -1): Promise<Date> {
  const origin = view.clock.dayAt(requireInstant(date, "Business-calendar date"))
  let remaining = count
  for (let searched = 0; searched < MAX_SEARCH_DAYS; searched += MAX_STEP_DAYS) {
    const near = origin + step * (searched + 1)
    const far = origin + step * Math.min(searched + MAX_STEP_DAYS, MAX_SEARCH_DAYS)
    const days = daysBetween(Math.min(near, far), Math.max(near, far))
    if (days.length === 0) break
    const calendar = await view.load(days[0]!, days[days.length - 1]!)
    for (const day of step === 1 ? days : days.reverse()) {
      if (calendar.hoursOn(day).length === 0 || !view.clock.hasDay(day)) continue
      remaining -= 1
      if (remaining === 0) return new Date(view.clock.instantAt(day * DAY_MS, "start"))
    }
  }
  throw searchExhausted("the requested business day")
}

/**
 * A `BusinessCalendarPort` over hours and dates the application supplies (docs/spec/business-calendar.md). It knows no
 * country and no holiday, reads UTC unless a request names a time zone, and takes the time zone rules from the platform.
 */
export function createBusinessCalendar(config: BusinessCalendarConfig): BusinessCalendar {
  const source = createSource(config?.calendars)

  const calendar: BusinessCalendar = {
    async isBusinessDay(date, options) {
      const view = new CalendarView(source, options)
      const day = view.clock.dayAt(requireInstant(date, "Business-calendar date"))
      return (await view.load(day, day)).hoursOn(day).length > 0
    },
    async nextBusinessDay(date, options) {
      return businessDayFrom(new CalendarView(source, options), date, 1, 1)
    },
    async workingWindows(from, to, options) {
      const view = new CalendarView(source, options)
      const range = requireRange(from, to)
      if (range.start === range.end) throw new ValidationError("A working-window range must end after it starts.")
      const windows = (await view.intervals(range.start, range.end)).map(({ start, end }) => ({ start: new Date(start), end: new Date(end) }))
      return validateWorkingWindows(new Date(range.start), new Date(range.end), windows)
    },
    async addBusinessDays(date, days, options) {
      const view = new CalendarView(source, options)
      if (!Number.isSafeInteger(days)) throw new ValidationError("The number of business days must be an integer.")
      if (days !== 0) return businessDayFrom(view, date, Math.abs(days), days > 0 ? 1 : -1)
      const day = view.clock.dayAt(requireInstant(date, "Business-calendar date"))
      await view.load(day, day)
      return new Date(view.clock.instantAt(day * DAY_MS, "start"))
    },
    async addWorkingTime(from, milliseconds, options) {
      const view = new CalendarView(source, options)
      const start = requireInstant(from, "Working-time start")
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new ValidationError("The working time to add must be a whole number of milliseconds, 0 or more.")
      if (milliseconds === 0) {
        const day = view.clock.dayAt(start)
        await view.load(day, day)
        return new Date(start)
      }
      let remaining = milliseconds
      let step = FIRST_STEP_DAYS
      for (let searched = 0; searched < MAX_SEARCH_DAYS;) {
        const next = Math.min(searched + step, MAX_SEARCH_DAYS)
        for (const window of await view.intervals(start + searched * DAY_MS, start + next * DAY_MS)) {
          const length = window.end - window.start
          if (length >= remaining) return new Date(window.start + remaining)
          remaining -= length
        }
        searched = next
        step = Math.min(step * 2, MAX_STEP_DAYS)
      }
      throw searchExhausted("the requested working time")
    },
    async workingTimeBetween(from, to, options) {
      const view = new CalendarView(source, options)
      const range = requireRange(from, to)
      return (await view.intervals(range.start, range.end)).reduce((total, { start, end }) => total + end - start, 0)
    },
    async isWorkingTime(instant, options) {
      const view = new CalendarView(source, options)
      const at = requireInstant(instant, "Working-time instant")
      return (await view.intervals(at, at + 1)).length > 0
    },
  }
  return Object.freeze(calendar)
}
