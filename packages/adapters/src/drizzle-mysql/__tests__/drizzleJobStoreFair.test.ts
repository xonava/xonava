import { describe, expect, it } from "vitest"
import { DrizzleMySqlJobStore } from "../drizzleJobStore"
import { createScriptedMySqlPool, type PoolCall } from "../../__tests__/support/scriptedPool"

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const row = (id: string, tenantId: string | null) => ({
  id, job_type: "t", job_version: 1, tenant_id: tenantId, scope: tenantId === null ? "system" : "tenant", scope_key: null, payload: "{}", status: "running", priority: 0, attempt: 0, max_attempts: 3,
  run_at: RUN_AT, next_attempt_at: null, worker_id: "w", lease_expires_at: RUN_AT, claim_token: "c", idempotency_key: null, fingerprint: "v1:x", correlation_id: null, last_error: null, result_payload: null,
  metadata: null, partition_key: null, created_at: RUN_AT, started_at: null, completed_at: null,
})

interface Script { groups: (string | null)[]; backlog?: Record<string, number>; running?: Record<string, number>; locked?: (tenant: string) => boolean; fail?: (call: PoolCall) => unknown }

function build(script: Script) {
  const backlog = new Map(script.groups.map((group) => [group, script.backlog?.[group ?? "-"] ?? 10]))
  const rows = new Map<string, ReturnType<typeof row>>()
  let sequence = 0
  const { pool, calls, events } = createScriptedMySqlPool((call) => {
    const failure = script.fail?.(call)
    if (failure !== undefined) throw failure
    const { sql, params } = call
    if (sql.startsWith("SELECT GET_LOCK")) { events.push(`lock ${params[0]}`); return [{ locked: (script.locked?.(params[0] as string) ?? true) ? 1 : 0 }] }
    if (sql.startsWith("SELECT RELEASE_LOCK")) { events.push(`unlock ${params[0]}`); return [{}] }
    if (sql.startsWith("SELECT COUNT(*) AS n")) return [{ n: script.running?.[params[0] as string] ?? 0 }]
    if (sql.startsWith("SELECT 1 FROM")) return (backlog.get(null) ?? 0) > 0 ? [{}] : []
    if (sql.startsWith("SELECT j.tenant_id")) {
      const after = sql.includes("j.tenant_id>?") ? (params[sql.includes("j.tenant_id<=?") ? params.length - 2 : params.length - 1] as string) : null
      const through = sql.includes("j.tenant_id<=?") ? (params.at(-1) as string) : null
      const next = script.groups.filter((group): group is string => group !== null && backlog.get(group)! > 0).find((group) => (after === null || group > after) && (through === null || group <= through))
      return next === undefined ? [] : [{ tenant_id: next }]
    }
    if (sql.startsWith("SELECT j.*")) {
      const group = sql.includes("j.tenant_id IS NULL") ? null : (params.at(-2) as string)
      const take = Math.min(params.at(-1) as number, backlog.get(group) ?? 0)
      backlog.set(group, backlog.get(group)! - take)
      return Array.from({ length: take }, () => { sequence += 1; const made = row(`j${String(sequence).padStart(3, "0")}`, group); rows.set(made.id, made); return made })
    }
    if (sql.startsWith("UPDATE")) return { affectedRows: 1 }
    if (sql.startsWith("SELECT * FROM")) return (params[0] as string[]).map((id) => rows.get(id))
    return []
  })
  const store = new DrizzleMySqlJobStore(pool as never)
  const claim = async (limit: number, fairness: object = {}, extra: object = {}) =>
    (await store.claimDue({ limit, workerId: "w", leaseDurationMs: 1000, requester: { scope: "system" }, fairness, ...extra } as never)).map((job) => job.tenantId ?? "-")
  const takes = () => calls.filter((call) => call.sql.startsWith("SELECT j.*"))
  return { store, claim, calls, events, takes }
}

describe("MySQL job store: fair claims", () => {
  it("claims each group's share inside one transaction, narrowed to that tenant", async () => {
    const { claim, events, takes, calls } = build({ groups: [null, "a", "b"] })
    expect(await claim(5)).toEqual(["-", "a", "b", "-", "a"])
    expect(events).toEqual(["begin", "commit", "release"])
    expect(takes()).toHaveLength(3)
    expect(takes()[0]!.sql).toContain("j.tenant_id IS NULL")
    expect(takes()[1]!.params.slice(-2)).toEqual(["a", 2])
    for (const call of takes()) {
      expect(call.sql).toContain("scope IN ('system','tenant')")
      expect(call.sql).toContain("j.claimable=1")
      expect(call.sql).toContain("FOR UPDATE SKIP LOCKED")
    }
    expect(calls.some((call) => call.sql.startsWith("SELECT GET_LOCK"))).toBe(false)
  })

  it("continues from the last group of the previous claim and wraps", async () => {
    const { claim } = build({ groups: ["a", "b", "c"] })
    expect(await claim(2)).toEqual(["a", "b"])
    expect(await claim(2)).toEqual(["c", "a"])
  })

  it("keeps a tenant requester inside its own scope", async () => {
    const { claim, takes } = build({ groups: ["a"] })
    await claim(1, {}, { requester: { scope: "tenant", tenantId: "a", actorId: "u" } })
    expect(takes()[0]!.sql).toContain("scope=? AND tenant_id=?")
    expect(takes()[0]!.sql).not.toContain("scope IN")
  })

  it("locks the picked tenants before the transaction, claims only the room left and releases after the commit", async () => {
    const { claim, events, takes } = build({ groups: [null, "a", "b", "c"], running: { a: 2, b: 3 } })
    expect(await claim(12, { maxRunningPerTenant: 3 })).toEqual(["-", "a", "c", "-", "c", "-", "c", "-", "-", "-", "-", "-"])
    expect(events).toEqual(["lock a", "lock b", "lock c", "begin", "commit", "unlock a", "unlock b", "unlock c", "release"])
    expect(takes().some((call) => call.params.includes("b"))).toBe(false)
  })

  it("leaves a tenant another dispatcher holds and never releases a lock it did not take", async () => {
    const { claim, events } = build({ groups: ["a", "b"], locked: (tenant) => tenant !== "a" })
    expect(await claim(4, { maxRunningPerTenant: 9 })).toEqual(["b", "b", "b", "b"])
    expect(events).toEqual(["lock a", "lock b", "begin", "commit", "unlock b", "release"])
  })

  it("rolls back, releases its locks and keeps its ring position when a claim fails", async () => {
    let broken = true
    const { claim, events } = build({ groups: ["a", "b"], fail: (call) => (broken && call.sql.startsWith("SELECT j.*") ? new Error("boom") : undefined) })
    await expect(claim(1, { maxRunningPerTenant: 2 })).rejects.toThrow("boom")
    expect(events).toEqual(["lock a", "begin", "rollback", "unlock a", "release"])
    broken = false
    expect(await claim(1)).toEqual(["a"])
  })

  it("repeats a claim that InnoDB rolled back as a deadlock", async () => {
    let failures = 1
    const { claim, events } = build({ groups: ["a"], fail: (call) => (call.sql.startsWith("SELECT j.*") && failures-- > 0 ? Object.assign(new Error("deadlock"), { errno: 1213 }) : undefined) })
    expect(await claim(1)).toEqual(["a"])
    expect(events).toEqual(["begin", "rollback", "release", "begin", "commit", "release"])
  })

  it("refuses an invalid setting", async () => {
    const { claim, calls } = build({ groups: ["a"] })
    await expect(claim(1, { maxRunningPerTenant: -1 })).rejects.toThrow(/positive safe integer/)
    expect(calls).toEqual([])
  })
})
