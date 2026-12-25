/**
 * Wall-clock time in an IANA time zone, over the platform's `Intl` data. The one place that builds zoned formatters:
 * schedules, sequences and the business calendar all read local time through it.
 */
export interface ZonedFields {
  /** `AD` or `BC`; `year` is the year of that era (44 BC is `44`). */
  readonly era: string
  readonly year: number
  /** 1 to 12. */
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  /** 0 is Sunday. */
  readonly weekday: number
}

// Constructing an Intl.DateTimeFormat is far more expensive than formatting with one, and an occurrence search formats many
// instants. The cache is bounded because zone names come from callers; an invalid zone is never cached.
const MAX_CACHED_TIME_ZONES = 256
const formatters = new Map<string, Intl.DateTimeFormat>()
const WEEKDAYS: Readonly<Record<string, number>> = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })

/** The formatter of `timeZone`. An unknown zone throws the platform's `RangeError`; each caller reports it as its own error. */
export function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    // The era keeps a year before 1 CE, which Intl reports as an era year, from being read as the CE year.
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, era: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      weekday: "short", hourCycle: "h23",
    })
    if (formatters.size >= MAX_CACHED_TIME_ZONES) formatters.delete(formatters.keys().next().value!)
    formatters.set(timeZone, formatter)
  }
  return formatter
}

export function zonedFields(instant: Date, timeZone: string): ZonedFields {
  const parts: Record<string, string> = {}
  for (const part of zonedFormatter(timeZone).formatToParts(instant)) parts[part.type] = part.value
  return {
    era: parts.era!, year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second), weekday: WEEKDAYS[parts.weekday!]!,
  }
}

/**
 * Date.UTC, except that years 0-99 are the years themselves (Date.UTC maps them to 1900-1999). Field overflow carries
 * like Date.UTC.
 */
export function utcMs(year: number, monthIndex: number, day = 1, hour = 0, minute = 0, second = 0): number {
  const date = new Date(0)
  date.setUTCFullYear(year, monthIndex, day)
  date.setUTCHours(hour, minute, second, 0)
  return date.getTime()
}

/**
 * The instants at which a zone's clock shows `localMs` (a wall-clock time written as if it were UTC), earliest first: none
 * when the clock skips it, two when it repeats. `offsets` are the zone's offsets around that time and `localMsAt` reads the
 * zone's clock, so each candidate is checked against the clock itself.
 */
export function instantsOfLocalTime(localMs: number, offsets: ReadonlySet<number>, localMsAt: (instantMs: number) => number): number[] {
  return [...offsets].map((offset) => localMs - offset).filter((instant) => localMsAt(instant) === localMs).sort((a, b) => a - b)
}
