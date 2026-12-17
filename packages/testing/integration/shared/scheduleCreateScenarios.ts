/**
 * Conformance scenarios for the schedule create path (`ScheduleWriteStore`) on the real PostgreSQL, MySQL and D1 schedule stores, over the
 * shipped schema: a schedule the framework creates must be indistinguishable, to the claim path and to a reader of the table, from the row a
 * host would have written by hand (the differential), must keep every column of its definition, and must be refused rather than degraded
 * when the table cannot hold what it needs.
 */
import { expect } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import type { ScheduleStore, ScheduleWriteStore } from "@xonava/core/execution"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { authorityFor } from "./executionAuthority.js"
import { clearRows, insertRow, readRows, type RefRow, type ScheduleDriver } from "./scheduleStoreDifferential.js"
import { scheduleRow } from "./scheduleStoreDifferentialScenarios.js"

const T0 = Date.UTC(2031, 0, 1)
const tenant = (tenantId: string) => ({ kind: "tenant", tenantId }) as const
const claimArgs = (workerId: string, now: number) => ({ workerId, limit: 20, now: new Date(now), leaseDurationMs: 600_000 })

async function rawAuthority(driver: ScheduleDriver, id: string): Promise<string | null> {
  const rows = await driver.all(`SELECT authority FROM ${driver.dialect.table} WHERE id=${driver.dialect.param(1)}`, [id])
  return (rows[0]?.authority as string | null | undefined) ?? null
}

/**
 * The differential. The same schedule written two ways (by the create path, and by hand the way a host does it, with the authority text
 * `encodeScheduleAuthority` produces) is claimed by the same `claimDueSchedules` and decodes to the same claim and the same table row, up
 * to the id and the lease. A tenant, a platform and a system schedule, with and without a scope key and a full lifecycle.
 */
export async function assertCreatedScheduleMatchesHostWrittenRow(driver: ScheduleDriver, store: ScheduleStore & ScheduleWriteStore): Promise<void> {
  const cases: Array<{ name: string; scope: RefRow["scope"]; tenantId: string | null; scopeKey: string | null; lifecycle: Partial<RefRow> }> = [
    { name: "tenant", scope: "tenant", tenantId: "tenant-1", scopeKey: null, lifecycle: {} },
    { name: "platform-default", scope: "platform", tenantId: null, scopeKey: null, lifecycle: {} },
    { name: "platform-keyed", scope: "platform", tenantId: null, scopeKey: "tenantless-a", lifecycle: {} },
    { name: "system-keyed", scope: "system", tenantId: null, scopeKey: "probe", lifecycle: {} },
    { name: "tenant-lifecycle", scope: "tenant", tenantId: "tenant-2", scopeKey: null, lifecycle: { effectiveFrom: T0 - 86_400_000, effectiveUntil: T0 + 86_400_000, remaining: 7, calendarKey: "cal-1", owner: "ops-team", description: "nightly report" } },
  ]
  for (const entry of cases) {
    await clearRows(driver)
    const executionScope = entry.scope === "tenant" ? tenant(entry.tenantId!) : entry.scope === "platform" ? { kind: "platform", platformKey: entry.scopeKey ?? "default" } as const : { kind: "system", systemKey: entry.scopeKey ?? "framework" } as const
    const authority = authorityFor(executionScope, { actorId: "creator" })
    const requester = entry.scope === "tenant" ? { scope: "tenant", tenantId: entry.tenantId!, actorId: "creator" } as const : entry.scope === "platform" ? { scope: "platform", actorId: "creator" } as const : { scope: "system" } as const
    const life = entry.lifecycle
    const lifecycle = {
      ...(life.effectiveFrom === undefined ? {} : { effectiveFrom: new Date(life.effectiveFrom!).toISOString() }), ...(life.effectiveUntil === undefined ? {} : { effectiveUntil: new Date(life.effectiveUntil!).toISOString() }),
      ...(life.remaining === undefined ? {} : { remainingOccurrences: life.remaining! }), ...(life.calendarKey === undefined ? {} : { calendarExclusionKey: life.calendarKey! }),
      ...(life.owner === undefined ? {} : { owner: life.owner! }), ...(life.description === undefined ? {} : { description: life.description! }),
    }
    // Created at 00:00 on 2031-01-01 for an hourly cron: the first occurrence is 01:00.
    const created = await store.createSchedule({
      requester, authority, now: new Date(T0),
      schedule: { id: `framework-${entry.name}`, executionScope, jobType: "sched.job", jobVersion: 1, payload: { b: 2, a: 1 }, cronExpression: "0 * * * *", timezone: "UTC", overlapPolicy: { type: "skip" }, misfirePolicy: { type: "queue_all" }, lifecycle },
    })
    expect(created.created).toBe(true)
    await insertRow(driver, scheduleRow(`host-${entry.name}`, { scope: entry.scope, tenantId: entry.tenantId, scopeKey: entry.scopeKey, payload: '{"a":1,"b":2}', cronExpression: "0 * * * *", overlapPolicy: "skip", misfirePolicy: "queue_all", nextRunAt: T0 + 3_600_000, ...life }))
    await driver.run(`UPDATE ${driver.dialect.table} SET authority=${driver.dialect.param(1)} WHERE id=${driver.dialect.param(2)}`, [encodeDurableExecutionAuthority(authority), `host-${entry.name}`])

    // The table: every column the two rows share is equal (the JSON column may reformat the payload, so it is compared as JSON).
    const rows = await readRows(driver)
    const framework = rows.get(`framework-${entry.name}`)!
    const host = rows.get(`host-${entry.name}`)!
    const { id: _a, payload: createdPayload, ...createdRest } = framework
    const { id: _b, payload: hostPayload, ...hostRest } = host
    expect(createdRest, entry.name).toEqual(hostRest)
    const json = (value: string): unknown => (typeof value === "string" ? JSON.parse(value) : value)
    expect(json(createdPayload)).toEqual(json(hostPayload))
    expect(JSON.parse((await rawAuthority(driver, `framework-${entry.name}`))!)).toEqual(JSON.parse((await rawAuthority(driver, `host-${entry.name}`))!))

    // The claim path: both are claimed together, oldest first, and decode to the same claim.
    const claims = await driver.store.claimDueSchedules(claimArgs("differential-worker", T0 + 3_600_000))
    expect(claims.map((claim) => claim.scheduleId).sort(), entry.name).toEqual([`framework-${entry.name}`, `host-${entry.name}`])
    const [made, wrote] = [claims.find((claim) => claim.scheduleId === `framework-${entry.name}`)!, claims.find((claim) => claim.scheduleId === `host-${entry.name}`)!]
    const strip = ({ scheduleId: _id, fence: _fence, payload, ...rest }: typeof made) => ({ ...rest, payload: JSON.parse(payload) as unknown })
    expect(strip(made), entry.name).toEqual(strip(wrote))
    expect(made.authority).toEqual(authority)
    expect(made.executionScope).toEqual(executionScope)

    // The write surface reads the created row back as the claim saw it.
    const stored = await store.getSchedule({ scheduleId: `framework-${entry.name}`, requester })
    expect(stored).toMatchObject({ scheduleId: `framework-${entry.name}`, executionScope, scope: entry.scope, tenantId: entry.tenantId, overlapPolicy: { type: "skip" }, misfirePolicy: { type: "queue_all" }, lifecycle: { paused: false, ...lifecycle } })
    expect(stored!.authority).toEqual(authority)
  }
  await clearRows(driver)
}

/**
 * A table that cannot hold what the schedule needs refuses the create and writes nothing: a column map without the authority column, without
 * the scope key for a keyed scope, or without a lifecycle column the schedule sets. `withoutColumns` builds a store over the same table with
 * those columns left out of its column map (the MySQL store has a fixed schema and has no such configuration).
 */
export async function assertCreateRefusesWhatTheTableCannotHold(driver: ScheduleDriver, withoutColumns: (...columns: string[]) => ScheduleWriteStore): Promise<void> {
  await clearRows(driver)
  const executionScope = { kind: "platform", platformKey: "tenantless-a" } as const
  const authority = authorityFor(executionScope, { actorId: "creator" })
  const requester = { scope: "platform", actorId: "creator" } as const
  const base = { id: "unholdable", executionScope, jobType: "sched.job", jobVersion: 1, payload: {}, cronExpression: "0 * * * *" }
  const attempts: Array<[string, string[], Partial<typeof base> & { lifecycle?: object }]> = [
    ["authority", ["authority"], {}],
    ["scopeKey", ["scopeKey"], {}],
    ["owner", ["owner"], { lifecycle: { owner: "ops" } }],
    ["remainingOccurrences", ["remainingOccurrences"], { lifecycle: { remainingOccurrences: 3 } }],
    ["effectiveFrom", ["effectiveFrom"], { lifecycle: { effectiveFrom: "2031-02-01T00:00:00.000Z" } }],
    ["description", ["description"], { lifecycle: { description: "d" } }],
    ["calendarExclusionKey", ["calendarExclusionKey"], { lifecycle: { calendarExclusionKey: "cal" } }],
  ]
  for (const [column, missing, schedule] of attempts) {
    await expect(withoutColumns(...missing).createSchedule({ requester, authority, now: new Date(T0), schedule: { ...base, ...schedule } as never }), column).rejects.toBeInstanceOf(ConfigurationError)
    expect((await readRows(driver)).size, `${column}: nothing was written`).toBe(0)
  }
  await clearRows(driver)
}
