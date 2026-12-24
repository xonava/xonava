# Business calendar

Business days, working hours and deadlines over hours and holidays that you supply
([exact rules](../spec/business-calendar.md)). The framework ships no country's holidays, and reads UTC unless you name an
IANA time zone.

## Define the hours

```ts
import {
  addCalendarDays, calendarDateOf, createBusinessCalendar, createCalendarExclusionProvider, startOfCalendarDate, type WorkingHours,
} from "@xonava/core/business-calendar"
```

```ts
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
```

Times are local. List several entries to leave a break. An end at or before the start passes midnight, and the whole shift
belongs to the day it starts: `{ start: "22:00", end: "06:00" }` on a Monday ends on Tuesday morning. `specialDays` win over
`holidays`, and both win over the week. Data that is wrong is refused when the calendar is created.

## Ask it

```ts
export async function replyDeadline(receivedAt: Date) {
  const berlin = { calendarKey: "support", timeZone: "Europe/Berlin" }
  const dueAt = await calendar.addWorkingTime(receivedAt, 4 * 3_600_000, berlin)
  const reminderDay = await calendar.addBusinessDays(receivedAt, 2, berlin)
  const openNow = await calendar.isWorkingTime(receivedAt, berlin)
  return { dueAt, reminderDay, openNow }
}
```

| Function | Answer |
|---|---|
| `isBusinessDay(date)` | whether the local date has hours |
| `nextBusinessDay(date)` | the start of the first business day after that date |
| `addBusinessDays(date, n)` | the start of the day `n` business days later, or earlier when `n` is negative |
| `isWorkingTime(instant)` | whether work is going on |
| `workingWindows(from, to)` | the working time in a range, as ordered windows |
| `addWorkingTime(from, ms)` | when that much work is done |
| `workingTimeBetween(from, to)` | the milliseconds of work in a range |

Working time is elapsed time: a night shift is an hour shorter or longer when the clocks change. A range or search covers at
most ten years; a calendar without working days is an error, not an endless loop. Pass `io` in the request to
hand on a signal and deadline.

## Keep holidays in your database

Pass a function instead of the data. It gets the first and last date needed, both inclusive, and runs on every call, so
cache in it if the calendar is asked often.

```ts
export function databaseCalendar(db: CalendarRows) {
  return createBusinessCalendar({
    calendars: async (key, { from, to }) => {
      const weekly = await db.weeklyHours(key)
      if (!weekly) return undefined // an unknown key is refused
      return { weekly, holidays: await db.closedDates(key, from, to) }
    },
  })
}
```

## Skip schedules on closed days

Pass the provider to the schedule dispatcher, and set a schedule's `calendarExclusionKey` to the calendar's key (`support`
here).

```ts
export const calendarExclusionProvider = createCalendarExclusionProvider(calendar, { timeZone: "Europe/Berlin" })
```

With `exclude: "non-working-time"` it also skips occurrences outside the hours of a business day.

## Dates without a calendar

```ts
export function dayRange(now: Date) {
  const today = calendarDateOf(now, "Europe/Berlin")
  const from = startOfCalendarDate(today, "Europe/Berlin")
  const to = startOfCalendarDate(addCalendarDays(today, 1), "Europe/Berlin")
  return { from, to } // 23 or 25 hours long when the clocks change
}
```
