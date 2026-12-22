import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { columnMap, execs, jobs, jobStore, newJob, requester, setup } from "./sqliteFixture"

const tenant = (tenantId: string) => ({ scope: "tenant" as const, tenantId, actorId: "u" })
const platform = { scope: "platform" as const, actorId: "u" }
const BASE = Date.UTC(2020, 0, 1)

async function seeded() {
  const fixture = await setup()
  const store = jobStore(fixture.db)
  let ordinal = 0
  const add = async (tenantId: string | null, count: number, extra: Record<string, unknown> = {}) => {
    for (let index = 0; index < count; index += 1) {
      ordinal += 1
      const executionScope = tenantId === null ? { kind: "system" as const, systemKey: "framework" } : { kind: "tenant" as const, tenantId }
      await store.enqueue({ job: newJob({ executionScope, runAt: new Date(BASE + ordinal), ...extra }), requester })
    }
  }
  const claim = (limit: number, fairness: object = {}, extra: { requester?: { scope: string; tenantId?: string; actorId?: string }; requireAuthority?: boolean; now?: Date } = {}) => store.claimDue({ limit, workerId: "w1", leaseDurationMs: 60_000, requester, fairness: { ...((extra.requester?.scope ?? "system") === "system" ? { reach: "all-tenants" } : {}), ...fairness }, ...extra } as never)
  const groups = async (limit: number, fairness: object = {}, extra: Parameters<typeof claim>[2] = {}) => (await claim(limit, fairness, extra)).map((job) => job.tenantId ?? "-")
  return { ...fixture, store, add, claim, groups }
}

describe("D1 job store: fair claims on a real SQLite engine", () => {
  it("declares tenant fairness", async () => {
    const { store } = await seeded()
    expect(store.capabilities.tenantFairness).toBe(true)
  })

  it("walks the ring from the no-tenant jobs through the tenants and on from where it stopped", async () => {
    const { add, groups } = await seeded()
    await add("b", 6)
    await add("a", 6)
    await add("c", 6)
    await add(null, 6)
    expect(await groups(2)).toEqual(["-", "a"])
    expect(await groups(2)).toEqual(["b", "c"])
    expect(await groups(3)).toEqual(["-", "a", "b"])
    // c, then the ring wraps to the no-tenant group.
    expect(await groups(2)).toEqual(["c", "-"])
  })

  it("serves the whole ring when fewer groups are due than slots, and hands spare slots to the backlog", async () => {
    const { add, groups } = await seeded()
    await add("huge", 20)
    await add("one", 1)
    expect((await groups(8)).sort()).toEqual(["huge", "huge", "huge", "huge", "huge", "huge", "huge", "one"])
  })

  it("keeps a tenant's claim order and reaches other tenants only with a system requester", async () => {
    const { add, claim, groups } = await seeded()
    await add("a", 2, { priority: 5 })
    await add("a", 1, { priority: 1 })
    await add("b", 2)
    await add(null, 1)
    expect((await claim(10, {}, { requester: tenant("a") })).map((job) => [job.tenantId, job.priority])).toEqual([["a", 1], ["a", 5], ["a", 5]])
    expect(await groups(10, {}, { requester: platform })).toEqual([])
    expect((await groups(10)).sort()).toEqual(["-", "b", "b"])
  })

  it("never claims past maxRunningPerTenant, counting live leases only, and does not limit the no-tenant jobs", async () => {
    const { add, claim, groups, d1 } = await seeded()
    await add("a", 5)
    await add(null, 4)
    expect((await groups(20, { maxRunningPerTenant: 2 })).sort()).toEqual(["-", "-", "-", "-", "a", "a"])
    expect(await claim(20, { maxRunningPerTenant: 2 })).toEqual([])
    d1.sqlite.exec("UPDATE dx_jobs SET lease_expires_at = 1 WHERE tenant_id = 'a' AND status = 'running'")
    expect(await groups(20, { maxRunningPerTenant: 3 })).toEqual(["a", "a", "a"])
  })

  it("skips a job whose partition sibling runs, within its tenant only", async () => {
    const { add, claim } = await seeded()
    await add("a", 2, { partitionKey: "p" })
    await add("b", 1, { partitionKey: "p" })
    expect((await claim(10)).map((job) => job.tenantId).sort()).toEqual(["a", "b"])
    expect(await claim(10)).toEqual([])
  })

  it("refuses to claim by authority when the column is not mapped, as the plain claim does", async () => {
    const { add, claim } = await seeded()
    await add("a", 2)
    await expect(claim(10, {}, { requireAuthority: true })).rejects.toThrow(/no 'authority' column/)
  })

  it("dead-letters an expired final attempt of any tenant before it claims", async () => {
    const { add, claim, d1, row } = await seeded()
    await add("a", 1, { maxAttempts: 1 })
    d1.sqlite.exec("UPDATE dx_jobs SET status = 'running', attempts = 1, lease_owner = 'old', claim_token = 't', lease_expires_at = 1")
    expect(await claim(10)).toEqual([])
    expect(row("SELECT status FROM dx_jobs")).toEqual({ status: "dead_letter" })
  })

  it("refuses an invalid setting and a session that cannot claim in one statement", async () => {
    const { add, claim, db } = await seeded()
    await add("a", 1)
    await expect(claim(1, { maxRunningPerTenant: 0 })).rejects.toThrow(ConfigurationError)
    const session = createDrizzleD1Adapter(db as never).repository
    const without = createDrizzleJobStore({ ...session, updateReturning: undefined } as never, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: columnMap(jobs), executions: columnMap(execs) } })
    await expect(without.claimDue({ limit: 1, workerId: "w", leaseDurationMs: 1000, requester, fairness: { reach: "all-tenants" } })).rejects.toThrow(/updateReturning/)
  })

  it("refuses a system claim without its reach and any other claim with one, claiming nothing", async () => {
    const { add, store, row } = await seeded()
    await add("a", 1)
    const claim = (who: object, fairness: object) => store.claimDue({ limit: 1, workerId: "w", leaseDurationMs: 1000, requester: who, fairness } as never)
    await expect(claim(requester, {})).rejects.toThrow(/reach to "all-tenants"/)
    for (const who of [tenant("a"), platform]) await expect(claim(who, { reach: "all-tenants" })).rejects.toThrow(/system requester only/)
    await expect(store.countWithoutAuthority!({ requester: tenant("a"), reach: "all-tenants" })).rejects.toThrow(/system requester only/)
    expect(row("SELECT status FROM dx_jobs")).toEqual({ status: "pending" })
  })
})
