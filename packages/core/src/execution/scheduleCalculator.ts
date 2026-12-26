import type {
  CronDisambiguation,
  CronTimezoneAdapter,
  LocalDateTime,
  PriorScheduleExecutionStatus,
  ScheduleDefinition,
} from "./types"
import { ConfigurationError, ValidationError } from "../domain/errors"
import { instantsOfLocalTime, utcMs, zonedFields, zonedFormatter } from "../kernel/zonedTime"

const MAX_ITERATIONS = 5256000

/** An Invalid Date compares false with everything, which would read as "not yet due" or "always due" depending on the comparison. */
function assertValidDate(value: unknown, label: string): asserts value is Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new ValidationError(`${label} must be a valid Date`, { label })
}

function parseField(field: string, min: number, max: number, normalize?: (value: number) => number): Set<number> {
  const values = new Set<number>()

  for (const part of field.split(",")) {
    const match = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/)
    if (!match) throw new Error(`Invalid cron field value: "${part}"`)

    const range = match[1] === "*"
      ? [min, max]
      : match[1]!.includes("-")
        ? match[1]!.split("-").map(Number)
        : match[2] === undefined
          ? [Number(match[1]), Number(match[1])]
          : [Number(match[1]), max]
    const start = Number(range[0])
    const end = range[1] === undefined ? start : Number(range[1])
    const step = match[2] === undefined ? 1 : Number(match[2])

    if (step <= 0 || !Number.isInteger(step)) throw new Error(`Cron step must be greater than zero: "${part}"`)
    if (start < min || end > max || start > end) throw new Error(`Cron range is outside ${min}-${max}: "${part}"`)

    for (let value = start; value <= end; value += step) values.add(normalize?.(value) ?? value)
  }

  return values
}

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  daysOfMonthWildcard: boolean
  months: Set<number>
  daysOfWeek: Set<number>
  daysOfWeekWildcard: boolean
}

export function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`Cron expression must have exactly 5 fields, got ${fields.length}: "${expression}"`)

  return {
    minutes: parseField(fields[0]!, 0, 59),
    hours: parseField(fields[1]!, 0, 23),
    daysOfMonth: parseField(fields[2]!, 1, 31),
    daysOfMonthWildcard: fields[2]!.startsWith("*"),
    months: parseField(fields[3]!, 1, 12),
    daysOfWeek: parseField(fields[4]!, 0, 7, (value) => value === 7 ? 0 : value),
    daysOfWeekWildcard: fields[4]!.startsWith("*"),
  }
}

function normalizeDayOfWeek(value: number): number {
  return value === 7 ? 0 : value
}

function dayMatches(local: LocalDateTime, cron: ParsedCron): boolean {
  if (!cron.months.has(local.month)) return false
  const domMatch = cron.daysOfMonth.has(local.day)
  const dowMatch = cron.daysOfWeek.has(normalizeDayOfWeek(local.dayOfWeek))
  // Vixie cron: a day field starting with "*" (including "*/n") is star-flagged; star-flagged
  // fields are still checked against their value set, and only when neither field is
  // star-flagged does the day-of-month OR day-of-week rule apply.
  if (cron.daysOfMonthWildcard || cron.daysOfWeekWildcard) return domMatch && dowMatch
  return domMatch || dowMatch
}

function matchesLocalCron(local: LocalDateTime, cron: ParsedCron): boolean {
  return dayMatches(local, cron) && cron.hours.has(local.hour) && cron.minutes.has(local.minute)
}

export function matchesCron(date: Date, cron: ParsedCron): boolean {
  return matchesLocalCron({
    year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
    hour: date.getHours(), minute: date.getMinutes(), dayOfWeek: date.getDay(),
  }, cron)
}

function localDateIsValid(local: LocalDateTime): boolean {
  const date = new Date(utcMs(local.year, local.month - 1, local.day))
  return date.getUTCFullYear() === local.year && date.getUTCMonth() + 1 === local.month && date.getUTCDate() === local.day
}

function hasPossibleCalendarDate(cron: ParsedCron): boolean {
  // With OR semantics any restricted day-of-week occurs in every month.
  if (!cron.daysOfMonthWildcard && !cron.daysOfWeekWildcard && cron.daysOfWeek.size > 0) return true
  for (let year = 2000; year < 2400; year++) {
    for (const month of cron.months) {
      const days = new Date(utcMs(year, month, 0)).getUTCDate()
      if ([...cron.daysOfMonth].some((day) => day <= days)) return true
    }
  }
  return false
}

function nextLocalMinute(local: LocalDateTime): LocalDateTime {
  return utcFields(new Date(utcMs(local.year, local.month - 1, local.day, local.hour, local.minute + 1)))
}

function previousLocalMinute(local: LocalDateTime): LocalDateTime {
  return utcFields(new Date(utcMs(local.year, local.month - 1, local.day, local.hour, local.minute - 1)))
}

/**
 * First wall-clock minute to examine after `afterUtc`. Normally that is the minute following the
 * wall clock of `afterUtc`. With "later" disambiguation a repeated wall-clock minute fires at its
 * second occurrence, so when `afterUtc` lies in the first pass of a fall-back overlap the repeated
 * minutes at or before afterUtc's own wall clock still have a later occurrence after afterUtc;
 * the search then starts at the beginning of that overlap.
 */
function firstLocalMinuteToExamine(afterUtc: Date, timezone: string, adapter: CronTimezoneAdapter, disambiguation: CronDisambiguation): LocalDateTime {
  const current = adapter.toLocalDateTimeParts(afterUtc, timezone)
  if (disambiguation !== "later") return nextLocalMinute(current)
  let start: LocalDateTime | undefined
  let probe = current
  for (let i = 0; i < 1440; i++) {
    const instant = adapter.localToUtc(probe, timezone, "later")
    if (!(instant > afterUtc)) break
    start = probe
    probe = previousLocalMinute(probe)
  }
  return start ?? nextLocalMinute(current)
}

function nextLocalDay(local: LocalDateTime): LocalDateTime {
  const date = localDateIsValid(local)
    ? new Date(utcMs(local.year, local.month - 1, local.day + 1))
    : new Date(utcMs(local.year, local.month, 1))
  return {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: 0, minute: 0, dayOfWeek: date.getUTCDay(),
  }
}

function nextLocalMonth(local: LocalDateTime, months: Set<number>): LocalDateTime {
  const sorted = [...months].sort((a, b) => a - b)
  const next = sorted.find((month) => month > local.month)
  const month = next ?? sorted[0]!
  const year = next === undefined && month <= local.month ? local.year + 1 : local.year
  return { year, month, day: 1, hour: 0, minute: 0, dayOfWeek: new Date(utcMs(year, month - 1, 1)).getUTCDay() }
}

function sameLocal(a: LocalDateTime, b: LocalDateTime): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute
}

export function createIntlCronTimezoneAdapter(): CronTimezoneAdapter {
  function toLocalDateTimeParts(utcDate: Date, timezone: string): LocalDateTime {
    try {
      zonedFormatter(timezone)
    } catch (error) {
      throw new ValidationError(`Invalid timezone: ${timezone}`, { timezone, cause: error })
    }
    const { year, month, day, hour, minute, weekday } = zonedFields(utcDate, timezone)
    return { year, month, day, hour, minute, dayOfWeek: weekday }
  }

  function localToUtc(local: LocalDateTime, timezone: string, disambiguation: CronDisambiguation = "skip"): Date {
    const localMs = utcMs(local.year, local.month - 1, local.day, local.hour, local.minute)
    // Schedules have minute precision, so the clock is read to the minute.
    const localMinuteAt = (instant: number): number => {
      const at = toLocalDateTimeParts(new Date(instant), timezone)
      return utcMs(at.year, at.month - 1, at.day, at.hour, at.minute)
    }
    const offsets = new Set<number>()
    for (const delta of [-2, -1, 0, 1, 2]) {
      const probe = localMs + delta * 86400000
      offsets.add(localMinuteAt(probe) - probe)
    }
    // Fields that only name a time by carrying over (30 February) exist nowhere.
    const candidates = sameLocal(utcFields(new Date(localMs)), local) ? instantsOfLocalTime(localMs, offsets, localMinuteAt) : []
    if (candidates.length === 0) {
      if (disambiguation === "reject") throw new Error(`Local time does not exist in ${timezone}`)
      return new Date(Number.NaN)
    }
    if (candidates.length > 1 && disambiguation === "reject") throw new Error(`Local time is ambiguous in ${timezone}`)
    return new Date(disambiguation === "later" ? candidates[candidates.length - 1]! : candidates[0]!)
  }

  return { toLocalDateTimeParts, localToUtc }
}

function utcFields(date: Date): LocalDateTime {
  return {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: date.getUTCHours(), minute: date.getUTCMinutes(), dayOfWeek: date.getUTCDay(),
  }
}

function createUtcCronTimezoneAdapter(): CronTimezoneAdapter {
  return {
    toLocalDateTimeParts: utcFields,
    localToUtc: (local) => new Date(utcMs(local.year, local.month - 1, local.day, local.hour, local.minute)),
  }
}

function getNextLocalOccurrence(
  cron: ParsedCron,
  afterUtc: Date,
  timezone: string,
  adapter: CronTimezoneAdapter,
  disambiguation: CronDisambiguation,
): Date | null {
  if (!hasPossibleCalendarDate(cron)) return null
  let local = firstLocalMinuteToExamine(afterUtc, timezone, adapter, disambiguation)
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (!localDateIsValid(local)) {
      local = nextLocalDay(local)
      continue
    }
    if (!cron.months.has(local.month)) {
      local = nextLocalMonth(local, cron.months)
      continue
    }
    if (!dayMatches(local, cron)) {
      local = nextLocalDay(local)
      continue
    }
    if (!cron.hours.has(local.hour)) {
      const nextHour = [...cron.hours].sort((a, b) => a - b).find((hour) => hour > local.hour)
      local = nextHour === undefined ? nextLocalDay(local) : { ...local, hour: nextHour, minute: 0 }
      continue
    }
    if (!cron.minutes.has(local.minute)) {
      const nextMinute = [...cron.minutes].sort((a, b) => a - b).find((minute) => minute > local.minute)
      local = nextMinute === undefined ? nextLocalMinute({ ...local, minute: 59 }) : { ...local, minute: nextMinute }
      continue
    }
    if (matchesLocalCron(local, cron)) {
      const candidate = adapter.localToUtc(local, timezone, disambiguation)
      if (candidate && candidate > afterUtc && sameLocal(adapter.toLocalDateTimeParts(candidate, timezone), local)) return candidate
    }
    local = nextLocalMinute(local)
  }
  return null
}

export interface ScheduleCalculationOptions {
  disambiguation?: CronDisambiguation
}

export function getNextOccurrence(
  expression: string,
  after: Date,
  timezone?: string,
  tzAdapter?: CronTimezoneAdapter,
  options: ScheduleCalculationOptions = {},
): Date | null {
  const cron = parseCronExpression(expression)
  assertValidDate(after, "Schedule occurrence search start")
  const adapter = tzAdapter ?? (timezone === undefined ? createUtcCronTimezoneAdapter() : createIntlCronTimezoneAdapter())
  const zone = timezone ?? "UTC"
  return getNextLocalOccurrence(cron, after, zone, adapter, options.disambiguation ?? "skip")
}

export function shouldFireSchedule(args: {
  schedule: Pick<ScheduleDefinition, "cronExpression" | "timezone" | "enabled" | "misfirePolicy" | "overlapPolicy" | "nextRunAt" | "lastRunAt" | "lastStatus">
  now: Date
  priorExecutionStatus?: PriorScheduleExecutionStatus | null
  tzAdapter?: CronTimezoneAdapter
}): "fire" | "skip" | "queue" | "ignore" {
  if (!args.schedule.enabled || !args.schedule.nextRunAt) return "ignore"
  assertValidDate(args.now, "Schedule fire time")
  assertValidDate(args.schedule.nextRunAt, "Schedule nextRunAt")
  if (args.now < args.schedule.nextRunAt) return "ignore"
  if ((args.now.getTime() - args.schedule.nextRunAt.getTime()) / 60000 > 60 && args.schedule.misfirePolicy.type === "skip") return "skip"
  switch (args.schedule.overlapPolicy.type) {
    case "skip":
      if (args.priorExecutionStatus === "queued" || args.priorExecutionStatus === "running" ||
        (args.priorExecutionStatus == null && args.schedule.lastStatus === "running")) return "skip"
      return "fire"
    case "queue":
      return "queue"
    case "allow":
      return "fire"
  }
  return "fire"
}

export function computeScheduleOccurrences(args: {
  schedule: Pick<ScheduleDefinition, "cronExpression" | "enabled" | "nextRunAt">
  now: Date
  maxCount: number
  timezone?: string
  tzAdapter?: CronTimezoneAdapter
  disambiguation?: CronDisambiguation
}): Date[] {
  if (!Number.isSafeInteger(args.maxCount) || args.maxCount < 1) throw new ConfigurationError("Schedule occurrence maxCount must be a positive safe integer.")
  if (!args.schedule.enabled || !args.schedule.nextRunAt) return []
  assertValidDate(args.now, "Schedule occurrence window end")
  assertValidDate(args.schedule.nextRunAt, "Schedule nextRunAt")
  const results: Date[] = []
  let current = args.schedule.nextRunAt
  if (current <= args.now) results.push(current)
  while (results.length < args.maxCount) {
    const next = getNextOccurrence(
      args.schedule.cronExpression,
      current,
      args.timezone,
      args.tzAdapter,
      args.disambiguation === undefined ? {} : { disambiguation: args.disambiguation },
    )
    if (!next || next > args.now) break
    results.push(next)
    current = next
  }
  return results
}

export function calculateNextRun(
  expression: string,
  after: Date,
  timezone?: string,
  tzAdapter?: CronTimezoneAdapter,
  options?: ScheduleCalculationOptions,
): Date | null {
  return getNextOccurrence(expression, after, timezone, tzAdapter, options)
}

// Invalid month days (for example February 30 or February 29 in a non-leap year) follow cron's skip policy.
