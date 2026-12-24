---
"@xonava/core": minor
---

`createBusinessCalendar` in `@xonava/core/business-calendar` is a ready business calendar over hours, holidays and special days that the application supplies, as data or from a loader. It answers business days, working windows, adding business days and working time, and the working time between two instants, in UTC or any IANA time zone, correct over daylight-saving changes and night shifts. `createCalendarExclusionProvider` uses it to skip schedule occurrences, and `calendarDateOf`, `startOfCalendarDate` and `addCalendarDays` cover plain dates.
