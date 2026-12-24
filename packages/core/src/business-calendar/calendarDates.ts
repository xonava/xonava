import { ValidationError } from "../domain/errors"
import { instantsOfLocalTime, utcMs, zonedFields, zonedFormatter } from "../kernel/zonedTime"

/** Milliseconds of a day without a clock change; a calendar date is handled as a day number since 1970-01-01. */
export const DAY_MS = 86_400_000
const FIRST_DAY = utcMs(1, 0) / DAY_MS
const LAST_DAY = utcMs(9999, 11, 31) / DAY_MS
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const MAX_TIME_ZONE_LENGTH = 64

/** True for a day number within the years 1 to 9999, the dates `YYYY-MM-DD` can write. */
export function isRepresentableDay(day: number): boolean {
  return day >= FIRST_DAY && day <= LAST_DAY
}

/** The day number of a real `YYYY-MM-DD` date, or `undefined`. */
export function parseCalendarDate(text: unknown): number | undefined {
  const match = typeof text === "string" ? CALENDAR_DATE.exec(text) : null
  if (match === null) return undefined
  const day = utcMs(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS
  return isRepresentableDay(day) && formatCalendarDate(day) === text ? day : undefined
}

export function formatCalendarDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10)
}

function requireCalendarDate(date: string): number {
  const day = parseCalendarDate(date)
  if (day === undefined) throw new ValidationError("A calendar date must be a real date written as YYYY-MM-DD.")
  return day
}

export function requireInstant(instant: Date, label: string): number {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) throw new ValidationError(`${label} must be a valid Date.`)
  return instant.getTime()
}

/**
 * One time zone's clock. Offsets are read once per UTC midnight and kept for the life of the clock (one call), so a long
 * range costs one reading a day. A zone changes its offset at most once between two such readings, which holds for every
 * zone in the time zone database.
 */
export class ZoneClock {
  readonly #timeZone: string
  readonly #offsets = new Map<number, number>()

  constructor(timeZone: string) {
    if (typeof timeZone !== "string" || timeZone.length > MAX_TIME_ZONE_LENGTH) throw invalidTimeZone()
    try {
      zonedFormatter(timeZone)
    } catch {
      throw invalidTimeZone()
    }
    this.#timeZone = timeZone
  }

  /** What the clock shows at `instantMs`, written as if it were UTC. */
  localMsAt(instantMs: number): number {
    if (this.#timeZone === "UTC") return instantMs
    const local = zonedFields(new Date(instantMs), this.#timeZone)
    const year = local.era === "AD" ? local.year : 1 - local.year
    // Offsets are whole seconds, so the milliseconds are the instant's own.
    return utcMs(year, local.month - 1, local.day, local.hour, local.minute, local.second) + (instantMs - Math.floor(instantMs / 1000) * 1000)
  }

  /** The day number of the date the clock shows at `instantMs`; refused outside the years 1 to 9999. */
  dayAt(instantMs: number): number {
    const day = Math.floor(this.localMsAt(instantMs) / DAY_MS)
    if (!isRepresentableDay(day)) throw new ValidationError("A calendar instant must be within the years 1 to 9999.")
    return day
  }

  /**
   * The instant the clock shows `localMs`. A time the clock skips moves forward to the first instant after the gap. A time
   * it shows twice is the earlier instant as a start and the later one as an end.
   */
  instantAt(localMs: number, edge: "start" | "end"): number {
    const offsets = this.#offsetsAround(Math.floor(localMs / DAY_MS))
    const [offset] = offsets
    if (offsets.size === 1) return localMs - offset!
    const instants = instantsOfLocalTime(localMs, offsets, (instant) => this.localMsAt(instant))
    if (instants.length > 0) return edge === "start" ? instants[0]! : instants[instants.length - 1]!
    // Skipped: the clock is before localMs at `before` and past it at `after`; the jump is between them.
    let before = localMs - Math.max(...offsets)
    let after = localMs - Math.min(...offsets)
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2)
      if (this.localMsAt(middle) < localMs) before = middle
      else after = middle
    }
    return after
  }

  /** False for a date the zone left out altogether (Pacific/Apia had no 30 December 2011). */
  hasDay(day: number): boolean {
    return this.#offsetsAround(day).size === 1 || Math.floor(this.localMsAt(this.instantAt(day * DAY_MS, "start")) / DAY_MS) === day
  }

  /** The offsets in force while the clock can show `day`: no zone is further than a day from UTC. */
  #offsetsAround(day: number): ReadonlySet<number> {
    return new Set([this.#offsetAt(day - 1), this.#offsetAt(day), this.#offsetAt(day + 1), this.#offsetAt(day + 2)])
  }

  #offsetAt(day: number): number {
    let offset = this.#offsets.get(day)
    if (offset === undefined) {
      offset = this.localMsAt(day * DAY_MS) - day * DAY_MS
      this.#offsets.set(day, offset)
    }
    return offset
  }
}

function invalidTimeZone(): ValidationError {
  return new ValidationError("A calendar time zone must be an IANA time zone name of at most 64 characters, such as UTC or Europe/Berlin.")
}

/** The calendar date (`YYYY-MM-DD`) a clock in `timeZone` shows at `instant`. */
export function calendarDateOf(instant: Date, timeZone = "UTC"): string {
  return formatCalendarDate(new ZoneClock(timeZone).dayAt(requireInstant(instant, "Calendar instant")))
}

/**
 * The instant a calendar date starts in `timeZone`: its first midnight, or, where the clock skips midnight, the first
 * instant after the gap. A date the zone left out altogether starts where the next date starts.
 */
export function startOfCalendarDate(date: string, timeZone = "UTC"): Date {
  return new Date(new ZoneClock(timeZone).instantAt(requireCalendarDate(date) * DAY_MS, "start"))
}

/** `date` moved by `days` calendar days (negative moves back). No time zone applies to a calendar date. */
export function addCalendarDays(date: string, days: number): string {
  const day = requireCalendarDate(date)
  if (!Number.isSafeInteger(days)) throw new ValidationError("The number of calendar days must be an integer.")
  if (!isRepresentableDay(day + days)) throw new ValidationError("A calendar date must be within the years 1 to 9999.")
  return formatCalendarDate(day + days)
}
