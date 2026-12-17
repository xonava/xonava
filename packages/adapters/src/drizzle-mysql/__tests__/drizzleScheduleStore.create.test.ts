import { describe, expect, it } from "vitest"
import { ConflictError, ConfigurationError, TenantScopeViolationError, ValidationError } from "@xonava/core/domain"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { DrizzleMySqlScheduleStore } from "../drizzleScheduleStore"
import { createScriptedMySqlPool, type PoolCall, type PoolResponder } from "../../__tests__/support/scriptedPool"
import { CREATED_AT, issuedAuthority, newSchedule, tenantRequester, tenantScope } from "../../drizzle-shared/__tests__/scheduleCreateFixtures"

const authority = issuedAuthority()
const row = (over: Record<string, unknown> = {}) => ({
  id: "nightly", scope: "tenant", scope_key: null, tenant_id: "t1", job_type: "report", job_version: 1, payload: { a: 1, b: 2 }, cron_expression: "0 * * * *", timezone: "UTC", enabled: 1, overlap_policy: "allow", misfire_policy: "fire_now",
  next_run_at: new Date("2031-01-01T01:00:00.000Z"), last_run_at: null, last_status: null, paused: 0, effective_from: null, effective_until: null, remaining_occurrences: null, calendar_exclusion_key: null, owner: null, description: null,
  authority: encodeDurableExecutionAuthority(authority), ...over,
})
const build = (respond: PoolResponder) => { const scripted = createScriptedMySqlPool(respond); return { store: new DrizzleMySqlScheduleStore(scripted.pool as never), ...scripted } }
const create = (store: DrizzleMySqlScheduleStore, over: Partial<Parameters<DrizzleMySqlScheduleStore["createSchedule"]>[0]> = {}) => store.createSchedule({ requester: tenantRequester, schedule: newSchedule(), authority, now: CREATED_AT, ...over })
const isInsert = (call: PoolCall) => call.sql.startsWith("INSERT")
const duplicate = () => Object.assign(new Error("Duplicate entry"), { errno: 1062 })

describe("MySQL schedule store: create", () => {
  it("inserts every column and reads the row back", async () => {
    const { store, calls } = build((call) => (isInsert(call) ? { affectedRows: 1 } : [row()]))
    const result = await create(store)
    expect(result.created).toBe(true)
    expect(result.schedule).toMatchObject({ scheduleId: "nightly", executionScope: tenantScope, payload: '{"a":1,"b":2}', enabled: true, authority })
    expect(calls[0]!.sql).toBe("INSERT INTO `schedules`(id,scope,scope_key,job_type,job_version,tenant_id,payload,cron_expression,timezone,enabled,overlap_policy,misfire_policy,next_run_at,failure_count,authority,paused,effective_from,effective_until,remaining_occurrences,calendar_exclusion_key,owner,description) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    expect(calls[0]!.params).toEqual(["nightly", "tenant", null, "report", 1, "t1", '{"a":1,"b":2}', "0 * * * *", "UTC", true, "allow", "fire_now", new Date("2031-01-01T01:00:00.000Z"), 0, encodeDurableExecutionAuthority(authority), false, null, null, null, null, null, null])
    expect(calls[1]!.sql).toBe("SELECT * FROM `schedules` WHERE id=? LIMIT 1")
  })

  it("stores a platform key and the lifecycle", async () => {
    const scope = { kind: "platform", platformKey: "tenantless-a" } as const
    const lifecycle = { paused: true, owner: "ops", description: "d", calendarExclusionKey: "cal", remainingOccurrences: 3, effectiveFrom: "2031-02-01T00:00:00.000Z", effectiveUntil: "2031-03-01T00:00:00.000Z" }
    const { store, calls } = build((call) => (isInsert(call) ? { affectedRows: 1 } : [row({ scope: "platform", tenant_id: null, scope_key: "tenantless-a" })]))
    const platformAuthority = issuedAuthority(scope)
    await create(store, { requester: { scope: "platform", actorId: "alice" }, authority: platformAuthority, schedule: newSchedule({ executionScope: scope, lifecycle }) })
    expect(calls[0]!.params).toEqual(["nightly", "platform", "tenantless-a", "report", 1, null, '{"a":1,"b":2}', "0 * * * *", "UTC", true, "allow", "fire_now", new Date("2031-01-01T01:00:00.000Z"), 0, encodeDurableExecutionAuthority(platformAuthority), true, new Date("2031-02-01T00:00:00.000Z"), new Date("2031-03-01T00:00:00.000Z"), 3, "cal", "ops", "d"])
  })

  it("replays on a duplicate key: the same request is the existing schedule, another is a conflict", async () => {
    const { store, calls } = build((call) => { if (isInsert(call)) throw duplicate(); return [row()] })
    expect(await create(store)).toMatchObject({ created: false, schedule: { scheduleId: "nightly" } })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.params).toEqual(["nightly"])
    await expect(create(store, { schedule: newSchedule({ jobVersion: 1, cronExpression: "5 * * * *" }) })).rejects.toBeInstanceOf(ConflictError)
    await expect(create(store, { authority: issuedAuthority(tenantScope, "mallory"), requester: { ...tenantRequester, actorId: "mallory" } })).rejects.toBeInstanceOf(ConflictError)
    const gone = build((call) => { if (isInsert(call)) throw duplicate(); return [] })
    await expect(create(gone.store)).rejects.toBeInstanceOf(ConflictError)
  })

  it("rethrows every other driver failure", async () => {
    const down = Object.assign(new Error("down"), { errno: 2013 })
    const { store } = build((call) => { if (isInsert(call)) throw down; return [] })
    await expect(create(store)).rejects.toBe(down)
  })

  it("fails when the created row cannot be read back", async () => {
    const { store } = build((call) => (isInsert(call) ? { affectedRows: 1 } : []))
    await expect(create(store)).rejects.toThrow(/Failed to read back created schedule nightly/)
  })

  it("writes nothing for a refused request", async () => {
    const { store, calls } = build(() => [row()])
    await expect(create(store, { authority: { ...authority } })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(create(store, { authority: issuedAuthority(tenantScope, "bob") })).rejects.toBeInstanceOf(TenantScopeViolationError)
    await expect(create(store, { schedule: newSchedule({ cronExpression: "61 * * * *" }) })).rejects.toBeInstanceOf(ValidationError)
    expect(calls).toEqual([])
  })
})

describe("MySQL schedule store: read and disable", () => {
  it("reads inside the requester's scope", async () => {
    const { store, calls } = build(() => [row()])
    expect((await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester }))!.scheduleId).toBe("nightly")
    expect(calls[0]).toMatchObject({ sql: "SELECT * FROM `schedules` WHERE id=? AND scope=? AND tenant_id=? LIMIT 1", params: ["nightly", "tenant", "t1"] })
    await store.getSchedule({ scheduleId: "x", requester: { scope: "platform", actorId: "a" } })
    expect(calls[1]).toMatchObject({ sql: "SELECT * FROM `schedules` WHERE id=? AND scope=? AND tenant_id IS NULL LIMIT 1", params: ["x", "platform"] })
    await store.getSchedule({ scheduleId: "x", requester: { scope: "system" } })
    expect(calls[2]!.params).toEqual(["x", "system"])
    expect(await build(() => []).store.getSchedule({ scheduleId: "x", requester: tenantRequester })).toBeNull()
  })

  it("decodes the lifecycle and a string payload", async () => {
    const { store } = build(() => [row({ payload: '{"s":1}', paused: 1, effective_from: "2031-02-01T00:00:00.000Z", remaining_occurrences: "2", owner: "ops", last_run_at: new Date(5_000), last_status: "fired" })])
    expect(await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester })).toMatchObject({ payload: '{"s":1}', lastRunAt: new Date(5_000), lastStatus: "fired", lifecycle: { paused: true, effectiveFrom: "2031-02-01T00:00:00.000Z", remainingOccurrences: 2, owner: "ops" } })
  })

  it("disables inside the scope and reports whether the schedule is disabled afterwards", async () => {
    let enabled = 1
    const { store, calls } = build((call) => { if (call.sql.startsWith("UPDATE")) { enabled = 0; return { affectedRows: 1 } }; return [row({ enabled })] })
    expect(await store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(true)
    expect(calls[0]).toMatchObject({ sql: "UPDATE `schedules` SET enabled=FALSE WHERE id=? AND scope=? AND tenant_id=?", params: ["nightly", "tenant", "t1"] })
    expect(calls[1]!.params).toEqual(["nightly", "tenant", "t1"])
    expect(await build(() => []).store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(false)
    expect(await build((call) => (call.sql.startsWith("UPDATE") ? { affectedRows: 0 } : [row({ enabled: 1 })])).store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(false)
  })
})
