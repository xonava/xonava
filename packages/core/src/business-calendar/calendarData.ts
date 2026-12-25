import { ConfigurationError } from "../domain/errors"
import { parseCalendarDate } from "./calendarDates"

/**
 * One stretch of work in local time, `HH:MM`. An end at or before the start passes midnight, and the whole stretch belongs
 * to the day it starts. `24:00` is allowed as an end.
 */
export interface WorkingHours { readonly start: string; readonly end: string }

export type CalendarWeekday = "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday"

/** What an application knows about one calendar. The framework ships none: hours and dates are the application's. */
export interface BusinessCalendarData {
  /** The hours of each weekday; several entries leave breaks between them. A weekday that is left out has none. */
  readonly weekly: Readonly<Partial<Record<CalendarWeekday, readonly WorkingHours[]>>>
  /** Dates (`YYYY-MM-DD`) without work. */
  readonly holidays?: readonly string[]
  /** Dates with their own hours, or `"closed"`. A special day wins over a holiday and over the week. */
  readonly specialDays?: Readonly<Record<string, readonly WorkingHours[] | "closed">>
}

/** Minutes from the local midnight of the day the stretch starts; the end is past 1440 when it passes midnight. */
export interface CompiledHours { readonly start: number; readonly end: number }
export interface CompiledCalendar {
  /** The hours of a day number; empty when the day has none. */
  hoursOn(day: number): readonly CompiledHours[]
}

const MAX_HOURS_PER_DAY = 24
const MAX_LISTED_DATES = 10_000
const MINUTES_PER_DAY = 1440
// Day number 0 (1970-01-01) was a Thursday.
const WEEKDAYS: readonly CalendarWeekday[] = Object.freeze(["thursday", "friday", "saturday", "sunday", "monday", "tuesday", "wednesday"])
const DATA_KEYS: readonly string[] = Object.freeze(["weekly", "holidays", "specialDays"])
const LOCAL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const CLOSED: readonly CompiledHours[] = Object.freeze([])

function refuse(calendarKey: string, problem: string, fix: string): ConfigurationError {
  return new ConfigurationError(`Business calendar ${JSON.stringify(calendarKey)} is invalid: ${problem}. Fix: correct the calendar data: ${fix}.`)
}

function requireRecord(value: unknown, calendarKey: string, label: string, keys?: readonly string[]): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refuse(calendarKey, `${label} must be an object`, `pass ${label} as a plain object`)
  if (keys !== undefined) {
    const unknown = Object.keys(value).find((key) => !keys.includes(key))
    if (unknown !== undefined) throw refuse(calendarKey, `${label} has the unknown field ${JSON.stringify(unknown)}`, `use only ${keys.join(", ")}`)
  }
  return value as Readonly<Record<string, unknown>>
}

function minutesOf(text: unknown): number | undefined {
  const match = typeof text === "string" ? LOCAL_TIME.exec(text) : null
  return match === null ? undefined : Number(match[1]) * 60 + Number(match[2])
}

function compileHours(value: unknown, calendarKey: string, label: string): readonly CompiledHours[] {
  if (!Array.isArray(value) || value.length > MAX_HOURS_PER_DAY) {
    throw refuse(calendarKey, `${label} must be a list of at most ${MAX_HOURS_PER_DAY} working hours`, `list its hours as { start: "09:00", end: "17:00" }`)
  }
  return Array.from(value as readonly unknown[], (entry) => {
    const hours = requireRecord(entry, calendarKey, `each entry of ${label}`, ["start", "end"])
    const start = minutesOf(hours.start)
    const end = hours.end === "24:00" ? MINUTES_PER_DAY : minutesOf(hours.end)
    if (start === undefined || end === undefined) throw refuse(calendarKey, `${label} has a time that is not HH:MM`, "write local times from 00:00 to 23:59, or 24:00 as an end")
    return { start, end: end <= start ? end + MINUTES_PER_DAY : end }
  })
}

function requireDay(text: unknown, calendarKey: string, label: string): number {
  const day = parseCalendarDate(text)
  if (day === undefined) throw refuse(calendarKey, `${label} has an entry that is not a real calendar date`, "write each date as YYYY-MM-DD")
  return day
}

/** Validates one calendar's data and copies it into lookup form, so a later change to the input has no effect. */
export function compileCalendar(calendarKey: string, value: unknown): CompiledCalendar {
  const data = requireRecord(value, calendarKey, "the calendar", DATA_KEYS)
  const weekly = requireRecord(data.weekly, calendarKey, "weekly", WEEKDAYS)
  const week = WEEKDAYS.map((weekday) => weekly[weekday] === undefined ? CLOSED : compileHours(weekly[weekday], calendarKey, `weekly.${weekday}`))

  const days = new Map<number, readonly CompiledHours[]>()
  const holidays = data.holidays ?? []
  if (!Array.isArray(holidays) || holidays.length > MAX_LISTED_DATES) throw refuse(calendarKey, `holidays must be a list of at most ${MAX_LISTED_DATES} dates`, "list each holiday as YYYY-MM-DD, or load only the dates asked for")
  for (const holiday of holidays as readonly unknown[]) days.set(requireDay(holiday, calendarKey, "holidays"), CLOSED)

  const special = Object.entries(requireRecord(data.specialDays ?? {}, calendarKey, "specialDays"))
  if (special.length > MAX_LISTED_DATES) throw refuse(calendarKey, `specialDays must have at most ${MAX_LISTED_DATES} dates`, "load only the dates asked for")
  for (const [date, hours] of special) days.set(requireDay(date, calendarKey, "specialDays"), hours === "closed" ? CLOSED : compileHours(hours, calendarKey, `specialDays["${date}"]`))

  return { hoursOn: (day) => days.get(day) ?? week[((day % 7) + 7) % 7]! }
}
