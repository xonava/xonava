import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { ConflictError, ConfigurationError, PersistenceError, ValidationError } from "@xonava/core/domain"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { createDrizzleScheduleStore } from "../drizzleScheduleStore"
import { createScriptedDb, type ScriptedHandler, type ScriptedOp } from "../../__tests__/support/scriptedDb"
import { CREATED_AT, issuedAuthority, newSchedule, tenantRequester, tenantScope } from "../../drizzle-shared/__tests__/scheduleCreateFixtures"

const schedules = pgTable("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: boolean("enabled"), overlapPolicy: text("overlap_policy"), misfirePolicy: text("misfire_policy"),
  nextRunAt: timestamp("next_run_at"), lastRunAt: timestamp("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"), leaseOwner: text("lease_owner"),
  leaseExpiresAt: timestamp("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"),
  paused: boolean("paused"), effectiveFrom: timestamp("effective_from"), effectiveUntil: timestamp("effective_until"), remainingOccurrences: integer("remaining_occurrences"),
  calendarExclusionKey: text("calendar_exclusion_key"), owner: text("owner"), description: text("description"), authority: text("authority"),
  quarantinedAt: timestamp("quarantined_at"), quarantineReason: text("quarantine_reason"),
})
const authority = issuedAuthority()
const stored = (over: Record<string, unknown> = {}) => ({
  id: "nightly", scope: "tenant", scopeKey: null, jobType: "report", jobVersion: 1, tenantId: "t1", payload: '{"a":1,"b":2}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true, overlapPolicy: "allow", misfirePolicy: "fire_now",
  nextRunAt: new Date("2031-01-01T01:00:00.000Z"), lastRunAt: null, lastStatus: null, paused: false, effectiveFrom: null, effectiveUntil: null, remainingOccurrences: null, calendarExclusionKey: null, owner: null, description: null,
  authority: encodeDurableExecutionAuthority(authority), ...over,
})
function build(handler: ScriptedHandler, without: string[] = []) {
  const scripted = createScriptedDb("pg", handler)
  const columns = Object.fromEntries(Object.entries(getTableColumns(schedules)).filter(([name]) => !without.includes(name)))
  const store = createDrizzleScheduleStore(scripted.db as never, { schedulesTable: schedules, columnMap: { schedules: columns as never } })
  return { store, ops: scripted.ops }
}
const create = (store: ReturnType<typeof build>["store"], over: Partial<Parameters<typeof store.createSchedule>[0]> = {}) => store.createSchedule({ requester: tenantRequester, schedule: newSchedule(), authority, now: CREATED_AT, ...over })
const insertOp = (ops: ScriptedOp[]) => ops.find((op) => op.kind === "insert")!

describe("PostgreSQL schedule store: create", () => {
  it("inserts with ON CONFLICT DO NOTHING and returns the created row decoded", async () => {
    const { store, ops } = build((op) => (op.kind === "insert" ? [stored()] : []))
    const result = await create(store)
    expect(result.created).toBe(true)
    expect(result.schedule).toMatchObject({ scheduleId: "nightly", executionScope: tenantScope, enabled: true, authority })
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: "insert", conflictDoNothing: true, returning: true })
    expect(ops[0]!.values).toEqual({
      id: "nightly", scope: "tenant", tenantId: "t1", jobType: "report", jobVersion: 1, payload: '{"a":1,"b":2}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true, overlapPolicy: "allow",
      misfirePolicy: "fire_now", nextRunAt: new Date("2031-01-01T01:00:00.000Z"), failureCount: 0, authority: encodeDurableExecutionAuthority(authority), paused: false,
    })
  })

  it("reads the existing row when the id is taken: the same request is a replay, another is a conflict", async () => {
    const { store, ops } = build((op) => (op.kind === "insert" ? [] : [stored()]))
    expect(await create(store)).toMatchObject({ created: false, schedule: { scheduleId: "nightly" } })
    expect(ops.map((op) => op.kind)).toEqual(["insert", "select"])
    expect(ops[1]!.where!.sql).toBe('"schedules"."id" = $1')
    expect(ops[1]!.where!.params).toEqual(["nightly"])
    await expect(create(store, { schedule: newSchedule({ cronExpression: "5 * * * *" }) })).rejects.toBeInstanceOf(ConflictError)
    await expect(create(store, { authority: issuedAuthority(tenantScope, "mallory"), requester: { ...tenantRequester, actorId: "mallory" } })).rejects.toBeInstanceOf(ConflictError)
    const gone = build((op) => (op.kind === "insert" ? [] : []))
    await expect(create(gone.store)).rejects.toBeInstanceOf(ConflictError)
  })

  it("normalizes a driver failure", async () => {
    const { store } = build((op) => { if (op.kind === "insert") throw Object.assign(new Error("down"), { code: "08006" }); return [] })
    await expect(create(store)).rejects.toBeInstanceOf(PersistenceError)
  })

  it("writes nothing for a refused request", async () => {
    const { store, ops } = build(() => [stored()])
    await expect(create(store, { authority: { ...authority } })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(create(store, { schedule: newSchedule({ timezone: "Mars/Olympus" }) })).rejects.toBeInstanceOf(ValidationError)
    expect(ops).toEqual([])
  })

  it("refuses a column map without the authority column", async () => {
    const { store, ops } = build(() => [], ["authority"])
    await expect(create(store)).rejects.toBeInstanceOf(ConfigurationError)
    expect(ops).toEqual([])
  })
})

describe("PostgreSQL schedule store: read and disable", () => {
  it("reads inside the requester's scope", async () => {
    const { store, ops } = build(() => [stored()])
    expect((await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester }))!.scheduleId).toBe("nightly")
    expect(ops[0]!.where!.sql).toBe('("schedules"."id" = $1 and "schedules"."scope" = $2 and "schedules"."tenant_id" = $3)')
    expect(ops[0]!.where!.params).toEqual(["nightly", "tenant", "t1"])
    await store.getSchedule({ scheduleId: "x", requester: { scope: "platform", actorId: "a" } })
    expect(ops[1]!.where!.sql).toBe('("schedules"."id" = $1 and "schedules"."scope" = $2)')
    expect(ops[1]!.where!.params).toEqual(["x", "platform"])
    await store.getSchedule({ scheduleId: "x", requester: { scope: "system" } })
    expect(ops[2]!.where!.params).toEqual(["x", "system"])
  })

  it("is absent when no row is in scope", async () => {
    const { store } = build(() => [])
    expect(await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBeNull()
  })

  it("disables inside the scope and reports whether the schedule is disabled afterwards", async () => {
    let enabled = true
    const { store, ops } = build((op) => { if (op.kind === "update") { enabled = false; return { rowCount: 1 } }; return [stored({ enabled })] })
    expect(await store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(true)
    expect(ops.map((op) => op.kind)).toEqual(["update", "select"])
    expect(ops[0]!.set).toEqual({ enabled: false })
    expect(ops[0]!.where!.params).toEqual(["nightly", "tenant", "t1"])
    expect(ops[1]!.where!.params).toEqual(["nightly", "tenant", "t1"])
    const missing = build(() => [])
    expect(await missing.store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(false)
    const stillEnabled = build((op) => (op.kind === "update" ? { rowCount: 0 } : [stored({ enabled: true })]))
    expect(await stillEnabled.store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(false)
  })
})
