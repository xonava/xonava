import { describe, expect, it } from "vitest"
import { DrizzleMySqlScheduleStore } from "../drizzleScheduleStore"
import { createScriptedMySqlPool, type PoolCall, type PoolResponder } from "../../__tests__/support/scriptedPool"

const NOW = new Date("2026-03-01T10:00:00.000Z")
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "s1", scope: "system", scope_key: null, tenant_id: null, job_type: "report", job_version: 1, payload: "{}", cron_expression: "0 * * * *", timezone: "UTC",
  overlap_policy: "skip", misfire_policy: "fire_now", next_run_at: NOW, last_run_at: null, last_status: "idle", paused: 0, effective_from: null, effective_until: null,
  remaining_occurrences: null, calendar_exclusion_key: null, owner: null, description: null, failure_count: 0, ...overrides,
})
const header = (affectedRows: number) => ({ affectedRows })
const isSelect = (call: PoolCall) => call.sql.startsWith("SELECT")
const build = (respond: PoolResponder) => {
  const scripted = createScriptedMySqlPool(respond)
  return { store: new DrizzleMySqlScheduleStore(scripted.pool as never), ...scripted }
}
const claimArgs = { workerId: "w1", limit: 5, leaseDurationMs: 60_000, now: NOW }

describe("MySQL schedule quarantine", () => {
  it("only scans schedules that are not quarantined", async () => {
    const { store, calls } = build((call) => (isSelect(call) ? [] : header(1)))
    await store.claimDueSchedules(claimArgs)
    expect(calls[0]!.sql).toContain("paused=FALSE AND quarantined_at IS NULL AND next_run_at<=?")
  })

  it("quarantines a row with an invalid scope, claims the rest in order, and reports it after the commit", async () => {
    const reported: Array<{ scheduleId: string; reason: string }> = []
    const { store, calls, events } = build((call) => (isSelect(call) ? [row({ id: "a" }), row({ id: "bad", scope: "bogus" }), row({ id: "c" })] : header(1)))
    const claims = await store.claimDueSchedules({ ...claimArgs, onQuarantined: (entry) => { reported.push(entry); events.push("reported") } })
    expect(claims.map((claim) => claim.scheduleId)).toEqual(["a", "c"])
    expect(reported).toEqual([{ scheduleId: "bad", reason: "invalid_scope" }])
    const quarantine = calls.find((call) => call.sql.includes("quarantined_at=UTC_TIMESTAMP(3)"))!
    expect(quarantine.sql).toBe("UPDATE `schedules` SET quarantined_at=UTC_TIMESTAMP(3),quarantine_reason=?,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=?")
    expect(quarantine.params).toEqual(["invalid_scope", "bad"])
    // The bad row is never leased: one batch lease update names only the two good rows, each under its own token.
    const leases = calls.filter((call) => call.sql.includes("last_status='running'"))
    expect(leases).toHaveLength(1)
    expect(leases[0]!.params[leases[0]!.params.length - 1]).toEqual(["a", "c"])
    expect(leases[0]!.params.slice(1, 5).filter((_, index) => index % 2 === 0)).toEqual(["a", "c"])
    expect(events).toEqual(["begin", "commit", "reported", "release"])
  })

  it("quarantines a scope that does not fit its identity (a tenant row without a tenant, a system row with one)", async () => {
    const { store } = build((call) => (isSelect(call) ? [row({ id: "t", scope: "tenant", tenant_id: null }), row({ id: "s", scope: "system", tenant_id: "t1" }), row({ id: "k", scope: "platform", scope_key: " " }), row({ id: "ok" })] : header(1)))
    const reported: string[] = []
    const claims = await store.claimDueSchedules({ ...claimArgs, onQuarantined: (entry) => { reported.push(entry.scheduleId) } })
    expect(claims.map((claim) => claim.scheduleId)).toEqual(["ok"])
    expect(reported).toEqual(["t", "s", "k"])
  })

  it("does not let a throwing observer fail the claim, and works without an observer", async () => {
    const { store } = build((call) => (isSelect(call) ? [row({ id: "bad", scope: null }), row({ id: "ok" })] : header(1)))
    await expect(store.claimDueSchedules({ ...claimArgs, onQuarantined: () => { throw new Error("observer down") } })).resolves.toHaveLength(1)
    await expect(store.claimDueSchedules(claimArgs)).resolves.toHaveLength(1)
  })

  it("keeps failing the claim for every other corrupt row", async () => {
    const { store, events } = build((call) => (isSelect(call) ? [row({ failure_count: -1 })] : header(1)))
    await expect(store.claimDueSchedules(claimArgs)).rejects.toThrow("missing or invalid failure_count")
    expect(events).toEqual(["begin", "rollback", "release"])
  })

  it("clears a quarantine and reports whether a row was quarantined", async () => {
    const hit = build(() => header(1))
    await expect(hit.store.clearScheduleQuarantine("bad")).resolves.toBe(true)
    expect(hit.calls[0]).toMatchObject({ sql: "UPDATE `schedules` SET quarantined_at=NULL,quarantine_reason=NULL WHERE id=? AND quarantined_at IS NOT NULL", params: ["bad"] })
    await expect(build(() => header(0)).store.clearScheduleQuarantine("ok")).resolves.toBe(false)
  })
})
