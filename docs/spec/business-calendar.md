# Business calendar

## Scope and requirements

A request contains a non-empty calendar key and a valid time zone identifier. The port determines whether an instant's local calendar date is a business day, returns the next business day strictly after that date, and returns working windows for a requested half-open interval `[from,to)`.

The range endpoints MUST be valid and strictly increasing. Every returned window has valid start strictly before end, lies wholly within the requested range, is ordered by start, and does not overlap a previous window. Boundary-touching windows MAY be distinct in a custom port. Returned timestamps MUST be defensively preserved. Working-time evaluation MUST handle daylight/timezone transitions and calendar exceptions deterministically.

## The built-in calendar

`createBusinessCalendar` implements the port over hours and dates the application supplies. It contains no country, holiday, money or other business rule, and takes time zone rules from the platform's `Intl` data. A request without a time zone is read in UTC.

### Data

One calendar has:

- `weekly`: per weekday, a list of `{ start, end }` in local time `HH:MM`. A weekday that is left out or has an empty list has no hours. An end at or before its start passes midnight, and the whole stretch belongs to the date it starts, so equal times are a full day. `24:00` is allowed as an end only.
- `holidays`: `YYYY-MM-DD` dates without hours.
- `specialDays`: a date to its own hours or `"closed"`.

A special day wins over a holiday, and a holiday wins over the week. A date is a **business day** when it has hours.

Data is validated and copied: static data once, when the calendar is created; loaded data on every use. An unknown field, a time that is not `HH:MM`, a date that does not exist, more than 24 entries a day, or more than 10,000 holidays or special days is a configuration error. A calendar key without data is a configuration error, never an empty calendar.

A loader receives the key, the first and last date the call needs (both inclusive) and the caller's `io`. It MUST return every holiday and special day within that range. A long search calls it for successive ranges. A cancelled or expired call fails before the next load, and a loader failure is passed on.

### Local time

1. Working time is elapsed time. A shift over a daylight-saving change is an hour shorter or longer than its written times.
2. A local time that does not exist moves forward to the first instant after the gap. Hours that lie wholly inside a gap vanish.
3. A local time that occurs twice is the earlier instant as a start and the later instant as an end.
4. A calendar date that a zone left out altogether (30 December 2011 in Samoa) has no hours and is not a business day.
5. A calendar date starts at its first midnight, or, where midnight does not exist, at the first instant after the gap.

### Results

- Every range is half-open: the end of a window is not working time.
- `workingWindows` merges windows that touch or overlap, so a night shift and the morning after it are one window.
- `nextBusinessDay` and `addBusinessDays` return the instant the date starts in the zone. The date of the given instant is never counted: `addBusinessDays(date, 1)` equals `nextBusinessDay(date)`, a negative count goes back, and `0` is the start of the date itself, business day or not.
- `addWorkingTime(from, ms)` is the earliest instant at which `workingTimeBetween(from, instant)` is `ms`. Work that ends with a shift is due at the end of that shift, not at the start of the next one. `0` is `from`. A negative amount is refused.
- `workingTimeBetween(a, b)` is `0` for equal instants and refuses `b` before `a`.
- A range is at most 3,653 days (10 years), and no search looks further than that. A search that ends without an answer is a configuration error, never an endless loop.
- Instants and dates outside the years 1 to 9999 are refused.

### Schedules

`createCalendarExclusionProvider(calendar)` is the dispatcher's `calendarExclusionProvider` ([calendar exclusion](execution.md)): a schedule's `calendarExclusionKey` is the calendar key. By default an occurrence on a date that is not a business day is excluded; `exclude: "non-working-time"` excludes every occurrence outside the working hours. It accepts any `BusinessCalendarPort`. The calendar is read in the provider's own `timeZone` (default UTC), not in the schedule's.

## Conformance

Invalid requests/ranges/windows are validation failures; unknown calendar behavior and provider failure MUST be explicit. Test empty results, working/non-working days, exact boundaries, invalid/reversed ranges, unordered/overlapping/out-of-range windows, holidays, exceptions, next-day behavior, defensive timestamps, and timezone transitions. The built-in calendar is compared with a minute-by-minute reading of the zone's clock around clock changes, including a skipped midnight and a skipped day. Traceability: `@xonava/core/business-calendar`; H1.
