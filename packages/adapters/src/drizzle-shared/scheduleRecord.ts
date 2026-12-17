import { ConfigurationError } from "@xonava/core/domain"
import { scheduleCreateMatches, scheduleIdConflict, type CreateScheduleResult, type PreparedSchedule, type StoredSchedule } from "@xonava/core/execution"
import { decodeScheduleScope } from "./scheduleQuarantine"
import { readStoredAuthority } from "./executionAuthority"
import { encodeJobScope } from "./jobScope"

/** A schedule row with every driver difference removed: dates are `Date`, booleans are booleans, the payload is text. */
export interface NormalizedScheduleRow {
  readonly id: unknown
  readonly scope: unknown
  readonly tenantId: string | null
  readonly scopeKey: unknown
  readonly jobType: unknown
  readonly jobVersion: unknown
  readonly payload: unknown
  readonly cronExpression: unknown
  readonly timezone: unknown
  readonly enabled: boolean
  readonly overlapPolicy: unknown
  readonly misfirePolicy: unknown
  readonly nextRunAt: Date | null
  readonly lastRunAt: Date | null
  readonly lastStatus: string | null
  readonly paused: boolean
  readonly effectiveFrom: Date | null
  readonly effectiveUntil: Date | null
  readonly remainingOccurrences: number | null
  readonly calendarExclusionKey: string | null
  readonly owner: string | null
  readonly description: string | null
  readonly authority: unknown
}

/** Decodes a stored schedule. A corrupt scope throws the same marked `ValidationError` a claim does. */
export function decodeStoredSchedule(row: NormalizedScheduleRow): StoredSchedule {
  const { scope, executionScope } = decodeScheduleScope(row.id, row.scope, row.tenantId, row.scopeKey)
  const lifecycle = {
    paused: row.paused,
    ...(row.effectiveFrom === null ? {} : { effectiveFrom: row.effectiveFrom.toISOString() }),
    ...(row.effectiveUntil === null ? {} : { effectiveUntil: row.effectiveUntil.toISOString() }),
    ...(row.remainingOccurrences === null ? {} : { remainingOccurrences: row.remainingOccurrences }),
    ...(row.calendarExclusionKey === null || row.calendarExclusionKey === "" ? {} : { calendarExclusionKey: row.calendarExclusionKey }),
    ...(row.owner === null || row.owner === "" ? {} : { owner: row.owner }),
    ...(row.description === null || row.description === "" ? {} : { description: row.description }),
  }
  return {
    scheduleId: String(row.id), executionScope, scope, tenantId: row.tenantId, jobType: String(row.jobType), jobVersion: Number(row.jobVersion),
    payload: typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload), cronExpression: String(row.cronExpression), timezone: String(row.timezone),
    enabled: row.enabled, overlapPolicy: { type: String(row.overlapPolicy) as "allow" }, misfirePolicy: { type: String(row.misfirePolicy) as "skip" },
    nextRunAt: row.nextRunAt, lastRunAt: row.lastRunAt, lastStatus: row.lastStatus, lifecycle, authority: readStoredAuthority(row.authority),
  }
}

/** A timestamp column value in any of the drivers' shapes (Date, ISO or SQL text, epoch milliseconds) as a Date; null stays null. */
export function toScheduleDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(typeof value === "number" ? value : String(value))
  if (!Number.isFinite(date.getTime())) throw new ConfigurationError("A schedule row holds a timestamp that is not a date. Fix: store the timestamp columns as dates, or repair the row.")
  return date
}

const OPTIONAL_LIFECYCLE_COLUMNS = ["paused", "effectiveFrom", "effectiveUntil", "remainingOccurrences", "calendarExclusionKey", "owner", "description"] as const

/**
 * The column values of a new schedule row. A column the column map does not have is refused when the schedule needs it, never dropped:
 * the authority column always, the scope key for a platform or system key other than the default, a lifecycle column when it is set.
 */
export function scheduleInsertValues(prepared: PreparedSchedule, schedules: Record<string, unknown>): Record<string, unknown> {
  const { scope, tenantId, scopeKey } = encodeJobScope(prepared.executionScope)
  const need = (column: string, why: string): void => {
    if (!schedules[column]) throw new ConfigurationError(`Schedule store column map has no '${column}' column, so ${why} cannot be stored. Fix: apply the migration that adds it and map the column.`)
  }
  need("authority", "the schedule's execution authority")
  const values: Record<string, unknown> = {
    id: prepared.id, scope, tenantId, jobType: prepared.jobType, jobVersion: prepared.jobVersion, payload: prepared.payload,
    cronExpression: prepared.cronExpression, timezone: prepared.timezone, enabled: true, overlapPolicy: prepared.overlapPolicy.type,
    misfirePolicy: prepared.misfirePolicy.type, nextRunAt: prepared.nextRunAt, failureCount: 0, authority: prepared.authorityJson,
  }
  if (scopeKey !== null) { need("scopeKey", `a ${scope} schedule with a non-default key`); values.scopeKey = scopeKey }
  const lifecycle = prepared.lifecycle
  const wanted: Record<(typeof OPTIONAL_LIFECYCLE_COLUMNS)[number], unknown> = {
    paused: lifecycle.paused, effectiveFrom: lifecycle.effectiveFrom === undefined ? undefined : new Date(lifecycle.effectiveFrom),
    effectiveUntil: lifecycle.effectiveUntil === undefined ? undefined : new Date(lifecycle.effectiveUntil), remainingOccurrences: lifecycle.remainingOccurrences,
    calendarExclusionKey: lifecycle.calendarExclusionKey, owner: lifecycle.owner, description: lifecycle.description,
  }
  for (const column of OPTIONAL_LIFECYCLE_COLUMNS) {
    const value = wanted[column]
    if (value === undefined) continue
    // `paused: false` is the default state: it is written when the column exists (a table without the default would read NULL as not
    // claimable) and needs no column otherwise. Everything else the caller set must be stored.
    if (column === "paused" && value === false && !schedules.paused) continue
    need(column, `the schedule's ${column === "paused" ? "paused state" : column}`)
    values[column] = value
  }
  return values
}

/** The id already exists: the same request again (same definition, same principal) is the existing schedule; anything else is a conflict. */
export function replayScheduleCreate(existing: StoredSchedule | null, prepared: PreparedSchedule): CreateScheduleResult {
  // No row to replay: the insert lost to some other constraint, which is a conflict too.
  if (existing === null || !scheduleCreateMatches(existing, prepared)) throw scheduleIdConflict(prepared.id)
  return { created: false, schedule: existing }
}

const optionalText = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))

/** Normalizes a row of a Drizzle schedule table (camelCase keys, as the PostgreSQL and D1 stores read them). */
export function normalizeDrizzleScheduleRow(row: Record<string, unknown>): NormalizedScheduleRow {
  return {
    id: row.id, scope: row.scope, tenantId: optionalText(row.tenantId), scopeKey: row.scopeKey ?? null, jobType: row.jobType, jobVersion: row.jobVersion, payload: row.payload,
    cronExpression: row.cronExpression, timezone: row.timezone, enabled: Boolean(row.enabled), overlapPolicy: row.overlapPolicy, misfirePolicy: row.misfirePolicy,
    nextRunAt: toScheduleDate(row.nextRunAt), lastRunAt: toScheduleDate(row.lastRunAt), lastStatus: optionalText(row.lastStatus), paused: Boolean(row.paused),
    effectiveFrom: toScheduleDate(row.effectiveFrom), effectiveUntil: toScheduleDate(row.effectiveUntil),
    remainingOccurrences: row.remainingOccurrences === null || row.remainingOccurrences === undefined ? null : Number(row.remainingOccurrences),
    calendarExclusionKey: optionalText(row.calendarExclusionKey), owner: optionalText(row.owner), description: optionalText(row.description), authority: row.authority,
  }
}
