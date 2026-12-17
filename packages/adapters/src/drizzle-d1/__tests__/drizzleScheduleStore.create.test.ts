import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConflictError, ConfigurationError, TenantScopeViolationError, ValidationError } from "@xonava/core/domain"
import { createDrizzleD1Adapter, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { setup } from "./sqliteFixture"
import { CREATED_AT, issuedAuthority, newSchedule, tenantRequester, tenantScope } from "../../drizzle-shared/__tests__/scheduleCreateFixtures"

const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const schedules = sqliteTable("dc_schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: integer("enabled", { mode: "boolean" }), overlapPolicy: text("overlap_policy"), misfirePolicy: text("misfire_policy"),
  nextRunAt: ts("next_run_at"), lastRunAt: ts("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"), leaseOwner: text("lease_owner"), leaseExpiresAt: integer("lease_expires_at"),
  claimToken: text("claim_token"), failureCount: integer("failure_count"), paused: integer("paused", { mode: "boolean" }), effectiveFrom: ts("effective_from"), effectiveUntil: ts("effective_until"), remainingOccurrences: integer("remaining_occurrences"),
  calendarExclusionKey: text("calendar_exclusion_key"), owner: text("owner"), description: text("description"), authority: text("authority"),
  quarantinedAt: ts("quarantined_at"), quarantineReason: text("quarantine_reason"),
})
const SCHEMA = ["CREATE TABLE dc_schedules (id TEXT PRIMARY KEY, job_type TEXT, job_version INTEGER, tenant_id TEXT, scope TEXT, scope_key TEXT, payload TEXT, cron_expression TEXT, timezone TEXT, enabled INTEGER, overlap_policy TEXT, misfire_policy TEXT, next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, failure_count INTEGER NOT NULL DEFAULT 0, paused INTEGER, effective_from INTEGER, effective_until INTEGER, remaining_occurrences INTEGER, calendar_exclusion_key TEXT, owner TEXT, description TEXT, authority TEXT, quarantined_at INTEGER, quarantine_reason TEXT)"]

async function build(options: { without?: string[]; session?: (session: never) => never } = {}) {
  const fixture = await setup({ extraSchema: SCHEMA })
  const session = createDrizzleD1Adapter(drizzle(fixture.d1 as never) as never).repository
  const columns = Object.fromEntries(Object.entries(getTableColumns(schedules)).filter(([name]) => !(options.without ?? []).includes(name)))
  const store = createDrizzleScheduleStore((options.session ? options.session(session as never) : session) as never, { schedulesTable: schedules, columnMap: { schedules: columns as never } })
  const state = (id: string) => fixture.d1.sqlite.prepare("SELECT * FROM dc_schedules WHERE id = ?").get(id) as Record<string, unknown> | undefined
  const count = () => (fixture.d1.sqlite.prepare("SELECT count(*) AS c FROM dc_schedules").get() as { c: number }).c
  return { ...fixture, store, state, count }
}
const create = (store: Awaited<ReturnType<typeof build>>["store"], over: Partial<Parameters<typeof store.createSchedule>[0]> = {}) => store.createSchedule({ requester: tenantRequester, schedule: newSchedule(), authority: issuedAuthority(), now: CREATED_AT, ...over })

describe("D1 schedule store: create, read and disable on a real SQLite engine", () => {
  it("creates the row with the authority text, the first occurrence and the enabled, unpaused state", async () => {
    const { store, state } = await build()
    const authority = issuedAuthority()
    const result = await create(store, { authority })
    expect(result.created).toBe(true)
    expect(result.schedule).toMatchObject({ scheduleId: "nightly", executionScope: tenantScope, scope: "tenant", tenantId: "t1", jobType: "report", jobVersion: 1, payload: '{"a":1,"b":2}', cronExpression: "0 * * * *", timezone: "UTC", enabled: true, lastStatus: null, lifecycle: { paused: false } })
    expect(result.schedule.nextRunAt).toEqual(new Date("2031-01-01T01:00:00.000Z"))
    expect(result.schedule.authority).toEqual(authority)
    expect(state("nightly")).toMatchObject({ scope: "tenant", tenant_id: "t1", scope_key: null, enabled: 1, paused: 0, failure_count: 0, overlap_policy: "allow", misfire_policy: "fire_now", authority: encodeDurableExecutionAuthority(authority), next_run_at: new Date("2031-01-01T01:00:00.000Z").getTime() })
  })

  it("stores a platform key and a full lifecycle", async () => {
    const { store, state } = await build()
    const scope = { kind: "platform", platformKey: "tenantless-a" } as const
    const lifecycle = { owner: "ops", description: "d", calendarExclusionKey: "cal", remainingOccurrences: 3, effectiveFrom: "2031-02-01T00:00:00.000Z", effectiveUntil: "2031-03-01T00:00:00.000Z" }
    const { schedule } = await create(store, { requester: { scope: "platform", actorId: "alice" }, authority: issuedAuthority(scope), schedule: newSchedule({ executionScope: scope, lifecycle }) })
    expect(schedule).toMatchObject({ executionScope: scope, scope: "platform", tenantId: null, lifecycle: { paused: false, ...lifecycle } })
    expect(state("nightly")).toMatchObject({ scope: "platform", tenant_id: null, scope_key: "tenantless-a", owner: "ops", remaining_occurrences: 3 })
  })

  it("returns the existing schedule for the same request and conflicts for any other, without changing the row", async () => {
    const { store, state } = await build()
    const first = await create(store)
    const before = state("nightly")
    expect(await create(store, { authority: issuedAuthority(tenantScope, "alice") })).toEqual({ created: false, schedule: first.schedule })
    await expect(create(store, { schedule: newSchedule({ cronExpression: "5 * * * *" }) })).rejects.toBeInstanceOf(ConflictError)
    await expect(create(store, { schedule: newSchedule({ payload: { a: 2 } }) })).rejects.toBeInstanceOf(ConflictError)
    await expect(create(store, { requester: { ...tenantRequester, actorId: "mallory" }, authority: issuedAuthority(tenantScope, "mallory") })).rejects.toBeInstanceOf(ConflictError)
    const other = { kind: "tenant", tenantId: "t2" } as const
    await expect(create(store, { requester: { scope: "tenant", tenantId: "t2", actorId: "alice" }, authority: issuedAuthority(other), schedule: newSchedule({ executionScope: other }) })).rejects.toBeInstanceOf(ConflictError)
    expect(state("nightly")).toEqual(before)
  })

  it("falls back to unique-violation detection on a session without the conflict clause", async () => {
    const withoutConflictClause = (session: Record<string, unknown>) => ({
      ...session,
      select: (session.select as (...args: unknown[]) => unknown).bind(session), update: (session.update as (...args: unknown[]) => unknown).bind(session),
      insert: (table: unknown) => { const builder = (session.insert as (t: unknown) => { values: (v: unknown) => Record<string, unknown> })(table); return { values: (values: unknown) => { const built = builder.values(values); const run = built as { then: (...args: unknown[]) => unknown; catch: (...args: unknown[]) => unknown }; return { then: run.then.bind(run), catch: run.catch.bind(run) } } } },
    }) as never
    const { store, count } = await build({ session: withoutConflictClause as never })
    expect((await create(store)).created).toBe(true)
    expect((await create(store)).created).toBe(false)
    await expect(create(store, { schedule: newSchedule({ jobType: "other" }) })).rejects.toBeInstanceOf(ConflictError)
    expect(count()).toBe(1)
  })

  it("persists nothing for authority core did not issue, or issued for another scope, version or actor", async () => {
    const { store, count } = await build()
    const authority = issuedAuthority()
    const text = encodeDurableExecutionAuthority(authority)
    const attempts: Array<[unknown, new (...args: never[]) => Error, Partial<Parameters<typeof store.createSchedule>[0]>?]> = [
      [undefined, ValidationError], [{ ...authority }, ConfigurationError], [JSON.parse(text), ConfigurationError],
      [issuedAuthority({ kind: "tenant", tenantId: "t2" }), TenantScopeViolationError], [issuedAuthority(tenantScope, "alice", 2), ConfigurationError], [issuedAuthority(tenantScope, "bob"), TenantScopeViolationError],
    ]
    for (const [forged, expected, over] of attempts) await expect(create(store, { authority: forged as never, ...(over ?? {}) })).rejects.toBeInstanceOf(expected)
    await expect(create(store, { schedule: newSchedule({ cronExpression: "nope" }) })).rejects.toBeInstanceOf(ValidationError)
    expect(count()).toBe(0)
  })

  it("refuses a column map that cannot hold the schedule, before writing", async () => {
    for (const [without, schedule] of [["authority", newSchedule()], ["scopeKey", newSchedule({ executionScope: { kind: "system", systemKey: "probe" } })], ["owner", newSchedule({ lifecycle: { owner: "ops" } })]] as const) {
      const { store, count } = await build({ without: [without] })
      const scope = schedule.executionScope
      const run = create(store, { schedule, authority: issuedAuthority(scope), requester: scope.kind === "system" ? { scope: "system" } : tenantRequester })
      await expect(run, without).rejects.toBeInstanceOf(ConfigurationError)
      expect(count()).toBe(0)
    }
  })

  it("reads and disables only inside the requester's scope", async () => {
    const { store, state } = await build()
    await create(store)
    const other = { scope: "tenant", tenantId: "t2", actorId: "alice" } as const
    expect((await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester }))!.scheduleId).toBe("nightly")
    for (const requester of [other, { scope: "platform", actorId: "alice" }, { scope: "system" }] as const) {
      expect(await store.getSchedule({ scheduleId: "nightly", requester })).toBeNull()
      expect(await store.disableSchedule({ scheduleId: "nightly", requester })).toBe(false)
    }
    expect(await store.getSchedule({ scheduleId: "missing", requester: tenantRequester })).toBeNull()
    expect(await store.disableSchedule({ scheduleId: "missing", requester: tenantRequester })).toBe(false)
    expect(state("nightly")!.enabled).toBe(1)
    expect(await store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(true)
    expect(await store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })).toBe(true)
    expect(state("nightly")!.enabled).toBe(0)
    expect((await store.getSchedule({ scheduleId: "nightly", requester: tenantRequester }))!.enabled).toBe(false)
    // A replay of the original request after the schedule was disabled is still the same request.
    expect((await create(store)).created).toBe(false)
  })

  it("a disabled schedule is not claimed", async () => {
    const { store } = await build()
    await create(store)
    await store.disableSchedule({ scheduleId: "nightly", requester: tenantRequester })
    expect(await store.claimDueSchedules({ workerId: "w", limit: 5, leaseDurationMs: 1_000, now: new Date("2032-01-01T00:00:00.000Z") })).toEqual([])
  })
})
