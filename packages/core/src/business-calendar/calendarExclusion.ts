import { ConfigurationError } from "../domain/errors"
import type { BusinessCalendarPort } from "./businessCalendar"

export interface CalendarExclusionOptions {
  /** The zone the calendar is read in; default `UTC`. It is independent of each schedule's own time zone. */
  readonly timeZone?: string
  /** `non-business-days` (default) skips occurrences on a date without hours; `non-working-time` skips every occurrence outside the hours. */
  readonly exclude?: "non-business-days" | "non-working-time"
}

/** The schedule dispatcher's `calendarExclusionProvider`: a schedule's `calendarExclusionKey` is the `calendarKey`. */
export function createCalendarExclusionProvider(calendar: BusinessCalendarPort, options: CalendarExclusionOptions = {}): { isExcluded(key: string, instant: Date): Promise<boolean> } {
  const { timeZone = "UTC", exclude = "non-business-days" } = options
  if (exclude !== "non-business-days" && exclude !== "non-working-time") throw new ConfigurationError("The calendar exclusion rule is unknown: exclude must be non-business-days or non-working-time. Fix: set exclude to one of those.")
  return Object.freeze({
    async isExcluded(calendarKey: string, instant: Date): Promise<boolean> {
      const request = { calendarKey, timeZone }
      if (exclude === "non-business-days") return !await calendar.isBusinessDay(instant, request)
      return (await calendar.workingWindows(instant, new Date(instant.getTime() + 1), request)).length === 0
    },
  })
}
