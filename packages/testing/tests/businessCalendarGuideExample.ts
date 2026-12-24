// Source of truth for the code blocks in docs/guides/business-calendar.md.
// businessCalendarGuide.test.ts compiles and runs this module and checks that every ```ts block in the guide appears here
// verbatim.
import type { BusinessCalendarData } from "@xonava/core/business-calendar"
import {
  addCalendarDays, calendarDateOf, createBusinessCalendar, createCalendarExclusionProvider, startOfCalendarDate, type WorkingHours,
} from "@xonava/core/business-calendar"

export interface CalendarRows {
  weeklyHours(key: string): Promise<BusinessCalendarData["weekly"] | undefined>
  closedDates(key: string, from: string, to: string): Promise<string[]>
}

const day: WorkingHours[] = [{ start: "09:00", end: "12:30" }, { start: "13:30", end: "17:30" }]

export const calendar = createBusinessCalendar({
  calendars: {
    support: {
      weekly: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day },
      holidays: ["2026-12-25"],
      specialDays: { "2026-12-24": [{ start: "09:00", end: "12:00" }], "2026-12-31": "closed" },
    },
  },
})

export async function replyDeadline(receivedAt: Date) {
  const berlin = { calendarKey: "support", timeZone: "Europe/Berlin" }
  const dueAt = await calendar.addWorkingTime(receivedAt, 4 * 3_600_000, berlin)
  const reminderDay = await calendar.addBusinessDays(receivedAt, 2, berlin)
  const openNow = await calendar.isWorkingTime(receivedAt, berlin)
  return { dueAt, reminderDay, openNow }
}

export function databaseCalendar(db: CalendarRows) {
  return createBusinessCalendar({
    calendars: async (key, { from, to }) => {
      const weekly = await db.weeklyHours(key)
      if (!weekly) return undefined // an unknown key is refused
      return { weekly, holidays: await db.closedDates(key, from, to) }
    },
  })
}

export const calendarExclusionProvider = createCalendarExclusionProvider(calendar, { timeZone: "Europe/Berlin" })

export function dayRange(now: Date) {
  const today = calendarDateOf(now, "Europe/Berlin")
  const from = startOfCalendarDate(today, "Europe/Berlin")
  const to = startOfCalendarDate(addCalendarDays(today, 1), "Europe/Berlin")
  return { from, to } // 23 or 25 hours long when the clocks change
}
