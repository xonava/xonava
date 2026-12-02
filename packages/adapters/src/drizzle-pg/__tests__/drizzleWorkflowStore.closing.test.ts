import { describe, expect, it } from "vitest"
import { workflowFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { ConfigurationError } from "@xonava/core/domain"
import type { WorkflowInstance } from "@xonava/core/workflow"
import { DrizzlePgWorkflowStore } from "../drizzleWorkflowStore"
import { createScriptedPgPool, type PoolCall, type PoolResponder } from "../../__tests__/support/scriptedPool"

const NOW = new Date("2026-01-01T00:00:00.000Z")
const scope = { kind: "system", systemKey: "framework" }
const fence = { instanceId: "wf1", fence: workflowFence("wf1", "w1", "tok"), revision: 3 }
const instance = (overrides: Partial<WorkflowInstance> = {}): WorkflowInstance => ({
  id: "wf1", workflowType: "order", workflowVersion: 1, executionScope: scope as never, status: "running", currentStep: "charge", variables: { n: 2 }, stepAttempt: 1, compensationStack: [] as never,
  waitingSignal: null, wakeAt: null, outcome: null, revision: 3, resumeSignalId: null, failure: null, leaseOwner: "w1", claimToken: "tok", leaseExpiresAt: NOW, createdAt: NOW, updatedAt: NOW, ...overrides,
}) as WorkflowInstance
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim()
const build = (respond: PoolResponder, schema?: string) => {
  const scripted = createScriptedPgPool(respond)
  return { store: new DrizzlePgWorkflowStore(scripted.pool as never, schema === undefined ? {} : { schema }), ...scripted }
}
const locked: PoolResponder = (call) => (call.sql.includes("FOR UPDATE") ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 1 })
const CLOSE = "UPDATE public.workflow_signals SET closed_at=clock_timestamp(),closed_reason=$2 WHERE instance_id=$1 AND consumed_at IS NULL AND closed_at IS NULL"
const closes = (calls: PoolCall[]) => calls.filter((call) => norm(call.sql).startsWith("UPDATE public.workflow_signals SET closed_at"))

describe("PostgreSQL workflow store: closing pending receipts", () => {
  it("closes the pending receipts in the commit of an instance that ends, after the instance update and before the commit", async () => {
    const reasons: Array<[string, string | null]> = [["succeeded", "terminal"], ["failed", "terminal"], ["compensation_failed", "terminal"], ["cancelled", "cancelled"], ["pending", null], ["compensating", null], ["running", null], ["waiting", null]]
    for (const [status, reason] of reasons) {
      const { store, calls } = build(locked)
      expect(await store.commit(fence, instance({ status: status as never, ...(status === "waiting" ? { wakeAt: new Date(9_000) } : {}) })), status).toBe(true)
      const sql = calls.map((call) => norm(call.sql).slice(0, 19))
      if (reason === null) { expect(closes(calls), status).toEqual([]); expect(sql.at(-1), status).toBe("COMMIT") } else {
        expect(closes(calls), status).toHaveLength(1)
        expect(norm(closes(calls)[0]!.sql), status).toBe(CLOSE)
        expect(closes(calls)[0]!.params, status).toEqual(["wf1", reason])
        expect(sql.slice(-3), status).toEqual(["UPDATE public.workf", "UPDATE public.workf", "COMMIT"])
        expect(norm(calls.at(-3)!.sql).startsWith("UPDATE public.workflows SET workflow_version"), status).toBe(true)
      }
    }
  })

  it("closes nothing when the fence is lost", async () => {
    const { store, calls, events } = build(() => ({ rows: [], rowCount: 0 }))
    expect(await store.commit(fence, instance({ status: "succeeded" as never }))).toBe(false)
    expect(closes(calls)).toEqual([])
    expect(events).toEqual(["BEGIN", "SELECT 1", "ROLLBACK", "release"])
  })

  it("rolls the commit back, closing included, when the close fails", async () => {
    const boom = new Error("close failed")
    const { store, events } = build((call) => { if (norm(call.sql).startsWith("UPDATE public.workflow_signals SET closed_at")) throw boom; return locked(call) })
    await expect(store.commit(fence, instance({ status: "succeeded" as never }))).rejects.toBe(boom)
    expect(events.slice(-3)).toEqual(["UPDATE PUBLIC.WORKFLOW_SIGNALS", "ROLLBACK", "release"])
  })

  it("cancel closes the receipts as cancelled when the instance is cancelled, and leaves them while it compensates", async () => {
    for (const [status, reason] of [["cancelled", "cancelled"], ["compensating", null]] as const) {
      const { store, calls } = build((call) => (norm(call.sql).startsWith("UPDATE public.workflows") ? { rows: [{ status }], rowCount: 1 } : { rows: [], rowCount: 0 }))
      expect(await store.cancel("wf1"), status).toBe(true)
      if (reason === null) expect(closes(calls), status).toEqual([]); else {
        expect(closes(calls).map((call) => [norm(call.sql), call.params]), status).toEqual([[CLOSE, ["wf1", reason]]])
        expect(calls.map((call) => norm(call.sql).slice(0, 12)).slice(-2)).toEqual(["UPDATE publi", "COMMIT"])
      }
    }
    const nothing = build(() => ({ rows: [], rowCount: 0 }))
    expect(await nothing.store.cancel("wf1")).toBe(false)
    expect(closes(nothing.calls)).toEqual([])
  })

  it("rolls the cancel back when closing fails", async () => {
    const boom = new Error("close failed")
    const { store, events } = build((call) => { if (norm(call.sql).startsWith("UPDATE public.workflow_signals")) throw boom; return { rows: [{ status: "cancelled" }], rowCount: 1 } })
    await expect(store.cancel("wf1")).rejects.toBe(boom)
    expect(events.slice(-2)).toEqual(["ROLLBACK", "release"])
  })

  it("never selects a closed receipt for consumption", async () => {
    const commit = build((call) => (call.sql.includes("FOR UPDATE") ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 }))
    await commit.store.commit(fence, instance({ status: "waiting" as never, waitingSignal: "go" }))
    expect(commit.calls.some((call) => call.sql.includes("consumed_at IS NULL AND closed_at IS NULL ORDER BY seq LIMIT 1"))).toBe(true)
  })
})

describe("PostgreSQL workflow store: pruning settled receipts", () => {
  const WINDOW = 2 * 86_400_000
  const cutoff = (column: string) => `${column} < clock_timestamp() - ($1 * interval '1 millisecond')`

  it("deletes closed receipts, then consumed ones the instance does not resume from, sharing one limit", async () => {
    const { store, calls } = build((call) => ({ rows: [], rowCount: call.sql.includes("q.closed_at") ? 3 : 2 }))
    expect(await store.prune({ olderThanMs: WINDOW, limit: 10 })).toEqual({ deleted: 5 })
    expect(calls.map((call) => [norm(call.sql), call.params])).toEqual([
      [`DELETE FROM public.workflow_signals s WHERE s.seq = ANY(ARRAY(SELECT q.seq FROM public.workflow_signals q WHERE ${cutoff("q.closed_at")} ORDER BY q.closed_at, q.seq LIMIT $2 FOR UPDATE SKIP LOCKED)) AND ${cutoff("s.closed_at")}`, [WINDOW, 10]],
      [`DELETE FROM public.workflow_signals s WHERE s.seq = ANY(ARRAY(SELECT q.seq FROM public.workflow_signals q WHERE ${cutoff("q.consumed_at")} AND NOT EXISTS (SELECT 1 FROM public.workflows w WHERE w.id = q.instance_id AND w.resume_signal_id = q.id) ORDER BY q.consumed_at, q.seq LIMIT $2 FOR UPDATE SKIP LOCKED)) AND ${cutoff("s.consumed_at")} AND NOT EXISTS (SELECT 1 FROM public.workflows w WHERE w.id = s.instance_id AND w.resume_signal_id = s.id)`, [WINDOW, 7]],
    ])
  })

  it("skips the consumed receipts when the closed ones fill the limit, and honours a schema", async () => {
    const { store, calls } = build(() => ({ rows: [], rowCount: 4 }), "tenant_schema")
    expect(await store.prune({ olderThanMs: WINDOW, limit: 4 })).toEqual({ deleted: 4 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain("tenant_schema.workflow_signals")
  })

  it("treats a missing row count as zero and validates the window and limit", async () => {
    const { store, calls } = build(() => ({ rows: [] }))
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 0 })
    expect(calls.map((call) => call.params)).toEqual([[WINDOW, 1000], [WINDOW, 1000]])
    await expect(store.prune({ olderThanMs: 1_000 })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(store.prune({ olderThanMs: WINDOW, limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(calls).toHaveLength(2)
  })
})
