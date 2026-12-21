import { describe, expect, it } from "vitest"
import { workflowFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { ConfigurationError } from "@xonava/core/domain"
import type { WorkflowInstance } from "@xonava/core/workflow"
import { DrizzleMySqlWorkflowStore } from "../drizzleWorkflowStore"
import { createScriptedMySqlPool, type PoolCall, type PoolResponder } from "../../__tests__/support/scriptedPool"

const NOW = new Date("2026-01-01T00:00:00.000Z")
const scope = { kind: "system", systemKey: "framework" }
const fence = { instanceId: "wf1", fence: workflowFence("wf1", "w1", "tok"), revision: 3 }
const instance = (overrides: Partial<WorkflowInstance> = {}): WorkflowInstance => ({
  id: "wf1", workflowType: "order", workflowVersion: 1, executionScope: scope as never, status: "running", currentStep: "charge", variables: { n: 2 }, stepAttempt: 1, compensationStack: [] as never,
  waitingSignal: null, wakeAt: null, outcome: null, revision: 3, resumeSignalId: null, failure: null, leaseOwner: "w1", claimToken: "tok", leaseExpiresAt: NOW, createdAt: NOW, updatedAt: NOW, ...overrides,
}) as WorkflowInstance
const header = (affectedRows: number) => ({ affectedRows })
const has = (call: PoolCall, text: string) => call.sql.includes(text)
const build = (respond: PoolResponder, options: Record<string, unknown> = {}) => {
  const scripted = createScriptedMySqlPool(respond)
  return { store: new DrizzleMySqlWorkflowStore(scripted.pool as never, options), ...scripted }
}
const CLOSE = "UPDATE `workflow_signals` SET closed_at=UTC_TIMESTAMP(3),closed_reason=? WHERE instance_id IN (?) AND consumed_at IS NULL AND closed_at IS NULL"
const closes = (calls: PoolCall[]) => calls.filter((call) => has(call, "SET closed_at="))
// No children: the cascade's locking select of the instance's children finds none.
const locked: PoolResponder = (call) => (has(call, "COUNT(*)") ? [{ n: 0 }] : (has(call, "parent_id IN (?)") || has(call, "has_children=1")) ? [] : has(call, "FOR UPDATE") ? [{ id: "wf1" }] : header(1))
const CHILDREN = "SELECT id FROM `workflows` WHERE id IN (?) AND has_children=1 ORDER BY id FOR UPDATE"

describe("MySQL workflow store: closing pending receipts", () => {
  it("closes the pending receipts in the commit of an instance that ends, after the instance update and before the commit", async () => {
    const reasons: Array<[string, string | null]> = [["succeeded", "terminal"], ["failed", "terminal"], ["compensation_failed", "terminal"], ["cancelled", "cancelled"], ["pending", null], ["compensating", null], ["running", null], ["waiting", null]]
    for (const [status, reason] of reasons) {
      const { store, calls, events } = build(locked)
      expect(await store.commit(fence, instance({ status: status as never, ...(status === "waiting" ? { wakeAt: new Date(9_000) } : {}) })), status).toBe(true)
      const cascades = ["failed", "compensation_failed", "cancelled", "compensating"].includes(status)
      // A plain step is one UPDATE on the pool; a status that ends the instance's work (and a signal wait) keeps the locking transaction.
      expect(events, status).toEqual(reason === null && !cascades ? [] : ["begin", "commit", "release"])
      // A status that ends the instance's work also cancels its live descendants: one locking select of its children, last before the commit.
      expect(calls.some((call) => call.sql === CHILDREN && JSON.stringify(call.params) === '[["wf1"]]'), status).toBe(cascades)
      if (reason === null) expect(closes(calls), status).toEqual([]); else {
        expect(closes(calls).map((call) => [call.sql, call.params]), status).toEqual([[CLOSE, [reason, ["wf1"]]]])
        expect(calls.at(cascades ? -3 : -2)!.sql.startsWith("UPDATE `workflows` SET workflow_version"), status).toBe(true)
        expect(calls.at(cascades ? -2 : -1)).toBe(closes(calls)[0])
      }
    }
  })

  it("closes nothing when the fence is lost, and rolls back when the close fails", async () => {
    const lost = build(() => [])
    expect(await lost.store.commit(fence, instance({ status: "succeeded" as never }))).toBe(false)
    expect(closes(lost.calls)).toEqual([])
    const boom = new Error("close failed")
    const failing = build((call) => { if (has(call, "SET closed_at=")) throw boom; return locked(call) })
    await expect(failing.store.commit(fence, instance({ status: "succeeded" as never }))).rejects.toBe(boom)
    expect(failing.events).toEqual(["begin", "rollback", "release"])
  })

  it("cancel closes the receipts as cancelled when the instance is cancelled, and leaves them while it compensates", async () => {
    for (const [status, reason] of [["cancelled", "cancelled"], ["compensating", null]] as const) {
      const { store, calls, events } = build((call) => (call.sql.startsWith("SELECT status") ? [{ status }] : (has(call, "parent_id IN (?)") || has(call, "has_children=1")) ? [] : header(1)))
      expect(await store.cancel("wf1"), status).toBe(true)
      expect(events, status).toEqual(["begin", "commit", "release"])
      expect(calls.find((call) => call.sql.startsWith("SELECT status"))!.sql, status).toBe("SELECT status FROM `workflows` WHERE id=? FOR UPDATE")
      expect(calls.find((call) => call.sql.startsWith("SELECT status"))!.params, status).toEqual(["wf1"])
      expect(calls.find((call) => call.sql.startsWith("UPDATE `workflows`"))!.params, status).toEqual(["wf1"])
      expect(calls.find((call) => call.sql.startsWith("UPDATE `workflows`"))!.sql, status).toContain("status=IF(JSON_LENGTH(compensation_stack)>0,'compensating','cancelled')")
      if (reason === null) expect(closes(calls), status).toEqual([]); else expect(closes(calls).map((call) => [call.sql, call.params]), status).toEqual([[CLOSE, ["cancelled", ["wf1"]]]])
    }
    const nothing = build(() => header(0))
    expect(await nothing.store.cancel("wf1")).toBe(false)
    expect(closes(nothing.calls)).toEqual([])
  })

  it("rolls the cancel back when the update or the close fails", async () => {
    const boom = new Error("failed")
    const closing = build((call) => { if (has(call, "SET closed_at=")) throw boom; return call.sql.startsWith("SELECT status") ? [{ status: "cancelled" }] : (has(call, "parent_id IN (?)") || has(call, "has_children=1")) ? [] : header(1) })
    await expect(closing.store.cancel("wf1")).rejects.toBe(boom)
    expect(closing.events).toEqual(["begin", "rollback", "release"])
    const updating = build(() => { throw boom })
    await expect(updating.store.cancel("wf1")).rejects.toBe(boom)
    expect(updating.events).toEqual(["begin", "rollback", "release"])
  })

  it("never selects a closed receipt for consumption, in a wait commit or a delivery", async () => {
    const commit = build((call) => (has(call, "FOR UPDATE") && has(call, "FROM `workflows`") ? [{ id: "wf1" }] : has(call, "FROM `workflow_signals`") ? [] : header(1)))
    await commit.store.commit(fence, instance({ status: "waiting" as never, waitingSignal: "go" }))
    expect(commit.calls.some((call) => has(call, "consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE"))).toBe(true)
    const delivered = build((call) => {
      if (has(call, "FROM `workflows`") && has(call, "FOR UPDATE")) return [{ status: "waiting", wake_at: null, waiting_signal: "go", revision: 1 }]
      if (has(call, "ORDER BY consumed_at,closed_at,seq")) return [{ id: "s1", seq: 1 }]
      return has(call, "SELECT id FROM") ? [] : header(1)
    })
    await delivered.store.deliverSignal({ id: "s1", instanceId: "wf1", name: "go", payload: {} })
    // A receipt for a name the instance waits on is consumed only while it is waiting: a running instance keeps it pending.
    const running = build((call) => {
      if (has(call, "FROM `workflows`") && has(call, "FOR UPDATE")) return [{ status: "running", wake_at: null, waiting_signal: "go", revision: 1 }]
      return has(call, "SELECT id FROM") ? [] : header(1)
    })
    await running.store.deliverSignal({ id: "s2", instanceId: "wf1", name: "go", payload: {} })
    expect(running.calls.some((call) => has(call, "SET consumed_at"))).toBe(false)
    expect(delivered.calls.some((call) => has(call, "consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE"))).toBe(true)
  })
})

describe("MySQL workflow store: pruning settled receipts", () => {
  const WINDOW = 2 * 86_400_000
  const cutoff = (column: string) => `${column}<TIMESTAMPADD(MICROSECOND,-?*1000,UTC_TIMESTAMP(3))`
  const referenced = (alias: string) => ` AND NOT EXISTS (SELECT 1 FROM \`workflows\` w WHERE w.id=${alias}.instance_id AND w.resume_signal_id=${alias}.id)`

  it("deletes closed receipts, then consumed ones the instance does not resume from, sharing one limit", async () => {
    const { store, calls } = build((call) => header(has(call, "q.closed_at") ? 3 : 2))
    expect(await store.prune({ olderThanMs: WINDOW, limit: 10 })).toEqual({ deleted: 5 })
    expect(calls.map((call) => [call.sql, call.params])).toEqual([
      [`DELETE s FROM \`workflow_signals\` s JOIN (SELECT seq FROM (SELECT q.seq FROM \`workflow_signals\` q WHERE ${cutoff("q.closed_at")} ORDER BY q.closed_at,q.seq LIMIT ?) picked) chosen ON chosen.seq=s.seq WHERE ${cutoff("s.closed_at")}`, [WINDOW, 10, WINDOW]],
      [`DELETE s FROM \`workflow_signals\` s JOIN (SELECT seq FROM (SELECT q.seq FROM \`workflow_signals\` q WHERE ${cutoff("q.consumed_at")}${referenced("q")} ORDER BY q.consumed_at,q.seq LIMIT ?) picked) chosen ON chosen.seq=s.seq WHERE ${cutoff("s.consumed_at")}${referenced("s")}`, [WINDOW, 7, WINDOW]],
    ])
  })

  it("skips the consumed receipts when the closed ones fill the limit, and honours table names", async () => {
    const { store, calls } = build(() => header(4), { tables: { workflowSignals: "alt_signals", workflows: "alt_workflows" } })
    expect(await store.prune({ olderThanMs: WINDOW, limit: 4 })).toEqual({ deleted: 4 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain("`alt_signals`")
    const consumed = build(() => header(0), { tables: { workflowSignals: "alt_signals", workflows: "alt_workflows" } })
    await consumed.store.prune({ olderThanMs: WINDOW })
    expect(consumed.calls[1]!.sql).toContain("`alt_workflows` w")
  })

  it("retries a statement that deadlocks, and validates the window and limit", async () => {
    let attempts = 0
    const { store, calls } = build(() => { if (attempts++ === 0) throw Object.assign(new Error("deadlock"), { errno: 1213 }); return header(1) })
    expect(await store.prune({ olderThanMs: WINDOW, limit: 1 })).toEqual({ deleted: 1 })
    expect(calls).toHaveLength(2)
    await expect(store.prune({ olderThanMs: 1_000 })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(store.prune({ olderThanMs: WINDOW, limit: 10_001 })).rejects.toBeInstanceOf(ConfigurationError)
  })
})
