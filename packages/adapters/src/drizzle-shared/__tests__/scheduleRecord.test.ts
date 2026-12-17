import { describe, expect, it } from "vitest"
import { ConflictError, ConfigurationError, ValidationError } from "@xonava/core/domain"
import { prepareScheduleCreate, type PreparedSchedule, type StoredSchedule } from "@xonava/core/execution"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { decodeStoredSchedule, normalizeDrizzleScheduleRow, replayScheduleCreate, scheduleInsertValues, toScheduleDate, type NormalizedScheduleRow } from "../scheduleRecord"
import { CREATED_AT, issuedAuthority, newSchedule, tenantRequester, tenantScope } from "./scheduleCreateFixtures"

const prepare = (schedule = newSchedule(), authority = issuedAuthority(), requester: Parameters<typeof prepareScheduleCreate>[0]["requester"] = tenantRequester) => prepareScheduleCreate({ requester, schedule, authority, now: CREATED_AT })
const COLUMNS = Object.fromEntries(["id", "scope", "scopeKey", "tenantId", "jobType", "jobVersion", "payload", "cronExpression", "timezone", "enabled", "overlapPolicy", "misfirePolicy", "nextRunAt", "failureCount", "authority", "paused", "effectiveFrom", "effectiveUntil", "remainingOccurrences", "calendarExclusionKey", "owner", "description"].map((name) => [name, { name }]))
const without = (...names: string[]) => Object.fromEntries(Object.entries(COLUMNS).filter(([name]) => !names.includes(name)))

describe("toScheduleDate", () => {
  it("reads every driver's timestamp shape and keeps absence", () => {
    const at = new Date("2031-01-01T01:00:00.000Z")
    expect(toScheduleDate(at)).toBe(at)
    expect(toScheduleDate(at.getTime())).toEqual(at)
    expect(toScheduleDate("2031-01-01T01:00:00.000Z")).toEqual(at)
    expect(toScheduleDate(0)).toEqual(new Date(0))
    expect(toScheduleDate(null)).toBeNull()
    expect(toScheduleDate(undefined)).toBeNull()
  })
  it("refuses a value that is not a date", () => {
    expect(() => toScheduleDate("not a date")).toThrow(ConfigurationError)
    expect(() => toScheduleDate(Number.NaN)).toThrow(/not a date/)
  })
})

describe("normalizeDrizzleScheduleRow and decodeStoredSchedule", () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    id: "s1", scope: "tenant", tenantId: "t1", scopeKey: null, jobType: "report", jobVersion: 2, payload: '{"a":1}', cronExpression: "0 * * * *", timezone: "UTC", enabled: 1, overlapPolicy: "skip", misfirePolicy: "queue_all",
    nextRunAt: 1_000, lastRunAt: null, lastStatus: null, paused: 0, effectiveFrom: null, effectiveUntil: null, remainingOccurrences: null, calendarExclusionKey: null, owner: null, description: null, authority: null, ...over,
  })
  it("decodes a minimal row", () => {
    const stored = decodeStoredSchedule(normalizeDrizzleScheduleRow(raw()))
    expect(stored).toEqual({
      scheduleId: "s1", executionScope: tenantScope, scope: "tenant", tenantId: "t1", jobType: "report", jobVersion: 2, payload: '{"a":1}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true,
      overlapPolicy: { type: "skip" }, misfirePolicy: { type: "queue_all" }, nextRunAt: new Date(1_000), lastRunAt: null, lastStatus: null, lifecycle: { paused: false }, authority: null,
    })
  })
  it("decodes the lifecycle, an object payload, a stored authority and platform and system keys", () => {
    const authority = issuedAuthority()
    const stored = decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({
      enabled: false, paused: true, payload: { a: 1 }, effectiveFrom: new Date("2031-01-01T00:00:00.000Z"), effectiveUntil: "2032-01-01T00:00:00.000Z", remainingOccurrences: "4", calendarExclusionKey: "cal", owner: "ops", description: "d",
      lastRunAt: 5_000, lastStatus: "fired", authority: encodeDurableExecutionAuthority(authority),
    })))
    expect(stored).toMatchObject({ enabled: false, payload: '{"a":1}', lastRunAt: new Date(5_000), lastStatus: "fired", authority })
    expect(stored.lifecycle).toEqual({ paused: true, effectiveFrom: "2031-01-01T00:00:00.000Z", effectiveUntil: "2032-01-01T00:00:00.000Z", remainingOccurrences: 4, calendarExclusionKey: "cal", owner: "ops", description: "d" })
    expect(decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ scope: "platform", tenantId: null, scopeKey: "tenantless-a" }))).executionScope).toEqual({ kind: "platform", platformKey: "tenantless-a" })
    expect(decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ scope: "system", tenantId: null }))).executionScope).toEqual({ kind: "system", systemKey: "framework" })
  })
  it("leaves empty optional text out of the lifecycle", () => {
    expect(decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ calendarExclusionKey: "", owner: "", description: "" }))).lifecycle).toEqual({ paused: false })
  })
  it("marks a corrupt authority instead of treating it as missing, and refuses a corrupt scope", () => {
    expect((decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ authority: "{not json" }))).authority as unknown as { corrupt: boolean }).corrupt).toBe(true)
    expect(() => decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ scope: "weird" })))).toThrow(ValidationError)
    expect(() => decodeStoredSchedule(normalizeDrizzleScheduleRow(raw({ scope: "tenant", tenantId: null })))).toThrow(ValidationError)
  })
  it("maps undefined optional columns to absence", () => {
    const { paused: _p, effectiveFrom: _f, owner: _o, remainingOccurrences: _r, ...sparse } = raw()
    const normalized = normalizeDrizzleScheduleRow(sparse)
    expect(normalized).toMatchObject({ paused: false, effectiveFrom: null, owner: null, remainingOccurrences: null })
  })
})

describe("scheduleInsertValues", () => {
  it("writes every column of a tenant schedule, with the authority text and no scope key", () => {
    const prepared = prepare()
    expect(scheduleInsertValues(prepared, COLUMNS)).toEqual({
      id: "nightly", scope: "tenant", tenantId: "t1", jobType: "report", jobVersion: 1, payload: '{"a":1,"b":2}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true, overlapPolicy: "allow",
      misfirePolicy: "fire_now", nextRunAt: new Date("2031-01-01T01:00:00.000Z"), failureCount: 0, authority: encodeDurableExecutionAuthority(prepared.authority), paused: false,
    })
  })
  it("writes a platform key to the scope key column, and the framework default as no key", () => {
    const keyed = { kind: "platform", platformKey: "tenantless-a" } as const
    expect(scheduleInsertValues(prepare(newSchedule({ executionScope: keyed }), issuedAuthority(keyed), { scope: "platform", actorId: "alice" }), COLUMNS)).toMatchObject({ scope: "platform", tenantId: null, scopeKey: "tenantless-a" })
    const standard = { kind: "system", systemKey: "framework" } as const
    const values = scheduleInsertValues(prepare(newSchedule({ executionScope: standard }), issuedAuthority(standard), { scope: "system" }), COLUMNS)
    expect(values).toMatchObject({ scope: "system", tenantId: null })
    expect("scopeKey" in values).toBe(false)
  })
  it("writes the lifecycle the schedule sets", () => {
    const prepared = prepare(newSchedule({ lifecycle: { paused: true, effectiveFrom: "2031-02-01T00:00:00.000Z", effectiveUntil: "2031-03-01T00:00:00.000Z", remainingOccurrences: 3, calendarExclusionKey: "cal", owner: "ops", description: "d" } }))
    expect(scheduleInsertValues(prepared, COLUMNS)).toMatchObject({
      paused: true, effectiveFrom: new Date("2031-02-01T00:00:00.000Z"), effectiveUntil: new Date("2031-03-01T00:00:00.000Z"), remainingOccurrences: 3, calendarExclusionKey: "cal", owner: "ops", description: "d",
    })
  })
  it("leaves out what the schedule does not set", () => {
    const values = scheduleInsertValues(prepare(), COLUMNS)
    for (const column of ["effectiveFrom", "effectiveUntil", "remainingOccurrences", "calendarExclusionKey", "owner", "description", "scopeKey"]) expect(column in values, column).toBe(false)
  })
  it("never drops authority: a table without the column refuses", () => {
    expect(() => scheduleInsertValues(prepare(), without("authority"))).toThrow(/no 'authority' column.*Fix:/)
  })
  it("refuses a table that cannot hold a non-default scope key or a lifecycle column the schedule sets", () => {
    const keyed = { kind: "system", systemKey: "probe" } as const
    expect(() => scheduleInsertValues(prepare(newSchedule({ executionScope: keyed }), issuedAuthority(keyed), { scope: "system" }), without("scopeKey"))).toThrow(/no 'scopeKey' column/)
    for (const [column, lifecycle] of [["effectiveFrom", { effectiveFrom: "2031-02-01T00:00:00.000Z" }], ["effectiveUntil", { effectiveUntil: "2031-03-01T00:00:00.000Z" }], ["remainingOccurrences", { remainingOccurrences: 2 }], ["calendarExclusionKey", { calendarExclusionKey: "c" }], ["owner", { owner: "o" }], ["description", { description: "d" }], ["paused", { paused: true }]] as const) {
      expect(() => scheduleInsertValues(prepare(newSchedule({ lifecycle })), without(column)), column).toThrow(new RegExp(`no '${column}' column`))
    }
  })
  it("does not need the paused column for a schedule that is not paused", () => {
    const values = scheduleInsertValues(prepare(), without("paused"))
    expect("paused" in values).toBe(false)
  })
})

describe("replayScheduleCreate", () => {
  const prepared: PreparedSchedule = prepare()
  const existing = (over: Partial<StoredSchedule> = {}): StoredSchedule => ({
    scheduleId: "nightly", executionScope: tenantScope, scope: "tenant", tenantId: "t1", jobType: "report", jobVersion: 1, payload: '{"b":2,"a":1}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true,
    overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: CREATED_AT, lastRunAt: null, lastStatus: null, lifecycle: { paused: false }, authority: prepared.authority, ...over,
  })
  it("returns the existing schedule for the same request", () => {
    const stored = existing()
    expect(replayScheduleCreate(stored, prepared)).toEqual({ created: false, schedule: stored })
  })
  it("conflicts for another definition, another principal, and when the row is gone", () => {
    expect(() => replayScheduleCreate(existing({ cronExpression: "5 * * * *" }), prepared)).toThrow(ConflictError)
    expect(() => replayScheduleCreate(existing({ authority: issuedAuthority(tenantScope, "mallory") }), prepared)).toThrow(ConflictError)
    expect(() => replayScheduleCreate(null, prepared)).toThrow(ConflictError)
  })
})

describe("NormalizedScheduleRow", () => {
  it("is what decodeStoredSchedule consumes", () => {
    const row: NormalizedScheduleRow = normalizeDrizzleScheduleRow({ id: "s", scope: "tenant", tenantId: "t1", jobType: "j", jobVersion: 1, payload: "{}", cronExpression: "* * * * *", timezone: "UTC", enabled: true, overlapPolicy: "allow", misfirePolicy: "skip" })
    expect(decodeStoredSchedule(row).scheduleId).toBe("s")
  })
})
