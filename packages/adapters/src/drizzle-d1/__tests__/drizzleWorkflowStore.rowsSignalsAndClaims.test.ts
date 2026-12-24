import { describe, expect, it } from "vitest"
import { workflowFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import type { WorkflowFence, WorkflowInstance } from "@xonava/core/workflow"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"

import { withoutHoldGuard } from "../../__tests__/support/holdGuard"
interface Prepared { readonly sql: string; binds: unknown[] }
interface Script {
  first?: (sql: string, binds: readonly unknown[]) => unknown
  all?: (sql: string, binds: readonly unknown[]) => unknown
  run?: (sql: string, binds: readonly unknown[]) => unknown
  batch?: (statements: readonly Prepared[]) => unknown[]
}
function stub(script: Script = {}) {
  const prepared: Prepared[] = []
  const batches: (readonly Prepared[])[] = []
  const db = {
    prepare(sql: string) {
      const statement: Prepared & Record<string, unknown> = {
        sql: withoutHoldGuard(sql), binds: [],
        bind(...values: unknown[]) { statement.binds = values; return statement },
        first: async () => (script.first ? script.first(sql, statement.binds) : null),
        all: async () => (script.all ? script.all(sql, statement.binds) : { success: true, results: [] }),
        run: async () => (script.run ? script.run(sql, statement.binds) : { success: true, meta: { changes: 1 } }),
      }
      prepared.push(statement)
      return statement
    },
    batch: async (statements: readonly Prepared[]) => { batches.push(statements); return script.batch ? script.batch(statements) : [] },
  }
  return { store: new DrizzleD1WorkflowStore(db as never), prepared, batches }
}

const baseRow = {
  id: "wf1", workflow_type: "order", workflow_version: 2, execution_scope: '{"kind":"system","systemKey":"framework"}', status: "pending", current_step: "reserve",
  variables: '{"n":1}', step_attempt: 3, compensation_stack: '["undo"]', revision: 5, created_at_ms: 1_000, updated_at_ms: 2_000,
}
const fence: WorkflowFence = { instanceId: "wf1", fence: workflowFence("wf1", "w1", "tok"), revision: 4 }
const instance = (overrides: Partial<WorkflowInstance> = {}): WorkflowInstance => ({
  id: "wf1", workflowType: "order", workflowVersion: 2, executionScope: { kind: "system", systemKey: "framework" }, status: "pending", currentStep: "next", variables: { n: 2 }, stepAttempt: 1,
  compensationStack: ["undo"], waitingSignal: null, wakeAt: null, outcome: null, revision: 4, resumeSignalId: null, failure: null, authority: null, leaseOwner: "w1", claimToken: "tok", leaseExpiresAt: null,
  createdAt: new Date(1_000), updatedAt: new Date(2_000), ...overrides,
}) as WorkflowInstance
const NOW = "CAST(unixepoch('subsec')*1000 AS INTEGER)"

describe("d1 workflow store row decoding", () => {
  it("maps absent optional columns to null and keeps zero timestamps as dates", async () => {
    const bare = await stub({ first: () => baseRow }).store.get("wf1")
    expect(bare).toEqual({
      id: "wf1", workflowType: "order", workflowVersion: 2, executionScope: { kind: "system", systemKey: "framework" }, status: "pending", currentStep: "reserve", variables: { n: 1 },
      stepAttempt: 3, compensationStack: ["undo"], waitingSignal: null, wakeAt: null, outcome: null, revision: 5, resumeSignalId: null, failure: null, authority: null, parentId: null, childKey: null, depth: 0, leaseOwner: null, claimToken: null,
      leaseExpiresAt: null, createdAt: new Date(1_000), updatedAt: new Date(2_000),
    })
    const nulls = await stub({ first: () => ({ ...baseRow, waiting_signal: null, wake_at_ms: null, outcome: null, resume_signal_id: null, lease_owner: null, claim_token: null, lease_expires_at_ms: null }) }).store.get("wf1")
    expect(nulls).toMatchObject({ waitingSignal: null, wakeAt: null, outcome: null, resumeSignalId: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    const full = await stub({ first: () => ({ ...baseRow, waiting_signal: "approved", wake_at_ms: 0, outcome: "succeeded", resume_signal_id: "s1", lease_owner: "w9", claim_token: "t9", lease_expires_at_ms: 5_000 }) }).store.get("wf1")
    expect(full).toMatchObject({ waitingSignal: "approved", wakeAt: new Date(0), outcome: "succeeded", resumeSignalId: "s1", leaseOwner: "w9", claimToken: "t9", leaseExpiresAt: new Date(5_000) })
    const emptyStrings = await stub({ first: () => ({ ...baseRow, waiting_signal: "", resume_signal_id: "", lease_owner: "", claim_token: "" }) }).store.get("wf1")
    expect(emptyStrings).toMatchObject({ waitingSignal: "", resumeSignalId: "", leaseOwner: "", claimToken: "" })
  })

  it("reads an instance by id with a parameterised select", async () => {
    const f = stub({ first: () => null })
    expect(await f.store.get("wf1")).toBeNull()
    expect(f.prepared[0]).toMatchObject({ sql: "SELECT * FROM framework_workflows WHERE id=?", binds: ["wf1"] })
  })
})

describe("d1 workflow store signal decoding", () => {
  const signalRow = { id: "s1", instance_id: "wf1", name: "approved", payload: '{"by":"x"}', delivered_at_ms: 3_000 }

  it("decodes object payloads and rejects anything else as absent", async () => {
    expect(await stub({ first: () => signalRow }).store.getSignal("wf1", "approved")).toEqual({ id: "s1", instanceId: "wf1", name: "approved", payload: { by: "x" }, deliveredAt: new Date(3_000) })
    expect(await stub({ first: () => null }).store.getSignal("wf1", "approved")).toBeNull()
    for (const payload of ["{broken", "null", "5", '"text"', "[1]", "true", undefined, null]) {
      expect(await stub({ first: () => ({ ...signalRow, payload }) }).store.getSignalById("wf1", "s1")).toBeNull()
    }
    expect(await stub({ first: () => ({ ...signalRow, payload: "{}" }) }).store.getSignalById("wf1", "s1")).toMatchObject({ payload: {} })
  })

  it("looks signals up by name (latest first) and by id", async () => {
    const f = stub({ first: () => signalRow })
    await f.store.getSignal("wf1", "approved")
    await f.store.getSignalById("wf1", "s1")
    expect(f.prepared[0]).toMatchObject({ sql: "SELECT id,instance_id,name,payload,delivered_at_ms FROM framework_workflow_signals WHERE instance_id=? AND name=? ORDER BY seq DESC LIMIT 1", binds: ["wf1", "approved"] })
    expect(f.prepared[1]).toMatchObject({ sql: "SELECT id,instance_id,name,payload,delivered_at_ms FROM framework_workflow_signals WHERE instance_id=? AND id=?", binds: ["wf1", "s1"] })
  })
})

describe("d1 workflow store claiming and leases", () => {
  it("claims nothing for invalid limits or lease durations, and allows a zero-length lease", async () => {
    const args = (overrides: Record<string, unknown>) => ({ workerId: "w", limit: 2, leaseDurationMs: 1_000, ...overrides }) as never
    for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: Number.NaN }, { limit: Number.POSITIVE_INFINITY }, { leaseDurationMs: -1 }, { leaseDurationMs: Number.NaN }, { leaseDurationMs: Number.POSITIVE_INFINITY }]) {
      const f = stub()
      expect(await f.store.claimDue(args(bad))).toEqual([])
      expect(f.prepared).toHaveLength(0)
    }
    const zero = stub({ all: () => ({ success: true, results: [] }) })
    expect(await zero.store.claimDue(args({ leaseDurationMs: 0 }))).toEqual([])
    expect(zero.prepared).toHaveLength(1)
    expect(zero.prepared[0]!.binds.slice(2)).toEqual([0, 2])
  })

  it("returns each claimed row with the worker and the shared claim token", async () => {
    const f = stub({ all: () => ({ success: true, results: [baseRow, { ...baseRow, id: "wf2" }] }) })
    const claims = await f.store.claimDue({ workerId: "w7", limit: 2, leaseDurationMs: 500 })
    const token = f.prepared[0]!.binds[1]
    expect(f.prepared[0]!.binds).toEqual(["w7", token, 500, 2])
    expect(typeof token).toBe("string")
    expect(claims.map((claim) => [claim.instance.id, claim.fence.owner, claim.fence.token])).toEqual([["wf1", "w7", token], ["wf2", "w7", token]])
    expect(await stub({ all: () => ({ success: true }) }).store.claimDue({ workerId: "w", limit: 1, leaseDurationMs: 1 })).toEqual([])
  })

  it("asserts the lease by owner, token and revision", async () => {
    const live = stub({ first: () => ({ id: "wf1" }) })
    expect(await live.store.assertLease(fence)).toBe(true)
    expect(live.prepared[0]!.binds).toEqual(["wf1", "w1", "tok", 4])
    expect(await stub({ first: () => null }).store.assertLease(fence)).toBe(false)
  })

  it("renews only for positive finite extensions and an exact single-row change", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const f = stub()
      expect(await f.store.renewLease(fence, bad)).toBe(false)
      expect(f.prepared).toHaveLength(0)
    }
    const ok = stub({ run: () => ({ success: true, meta: { changes: 1 } }) })
    expect(await ok.store.renewLease(fence, 250)).toBe(true)
    expect(ok.prepared[0]!.binds).toEqual([250, "wf1", "w1", "tok", 4])
    for (const result of [{ success: true, meta: { changes: 0 } }, { success: true, meta: { changes: 2 } }, { success: true, meta: {} }, { success: true }]) {
      expect(await stub({ run: () => result }).store.renewLease(fence, 250)).toBe(false)
    }
  })
})

describe("d1 workflow store commit", () => {
  it("commits a non-waiting transition under the fence with every column bound in order", async () => {
    const f = stub({ batch: () => [{ success: true, meta: { changes: 1 } }, { success: true }, { success: true }] })
    const wakeAt = new Date(9_000)
    expect(await f.store.commit(fence, instance({ wakeAt, outcome: "succeeded" as never, resumeSignalId: "s9", status: "compensating" as never }))).toBe(true)
    const [update] = f.prepared
    expect(update!.sql.startsWith("UPDATE framework_workflows SET workflow_version=?,status=?,current_step=?")).toBe(true)
    expect(update!.sql).toContain(`updated_at_ms=${NOW} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at_ms>${NOW}`)
    expect(update!.binds).toEqual([2, "compensating", "next", '{"n":2}', 1, '["undo"]', null, 9_000, "succeeded", null, "s9", "wf1", "w1", "tok", 4])
    const bare = stub()
    await bare.store.commit(fence, instance())
    expect(bare.prepared[0]!.binds.slice(7, 11)).toEqual([null, null, null, null])
  })

  it("accepts a non-waiting commit only when exactly one row changed", async () => {
    for (const [result, expected] of [[{ success: true, meta: { changes: 1 } }, true], [{ success: true, meta: { changes: 0 } }, false], [{ success: true, meta: { changes: 2 } }, false], [{ success: true, meta: {} }, false], [{ success: true }, false]] as const) {
      expect(await stub({ run: () => result }).store.commit(fence, instance())).toBe(expected)
    }
  })

  const waiting = () => instance({ status: "waiting" as never, waitingSignal: "approved", wakeAt: null })

  it("commits a signal wait as one batch: consume, fenced update, then restore", async () => {
    const f = stub({ batch: () => [{ success: true }, { success: true, meta: { changes: 1 } }, { success: true }] })
    expect(await f.store.commit(fence, waiting())).toBe(true)
    expect(f.prepared).toHaveLength(3)
    expect(f.batches).toHaveLength(1)
    const [consume, update, restore] = f.batches[0]!
    expect(f.prepared.map((p) => p)).toEqual([consume, update, restore])
    expect(consume!.sql.startsWith("UPDATE framework_workflow_signals SET consumed_at_ms=")).toBe(true)
    expect(consume!.binds).toEqual([5, "wf1", "approved", "wf1", "w1", "tok", 4])
    const resume = ["wf1", "approved", 5]
    expect(update!.binds).toEqual([2, ...resume, "waiting", "next", '{"n":2}', ...resume, 1, '["undo"]', "approved", ...resume, null, null, null, ...resume, "wf1", "w1", "tok", 4])
    expect(restore!.sql).toContain("WHERE changes()=0 AND instance_id=? AND consumed_revision=?")
    expect(restore!.binds).toEqual(["wf1", 5, "wf1", 4])
  })

  it("accepts a signal-wait commit only on a single-row change from the update statement", async () => {
    for (const results of [[{}, { meta: { changes: 0 } }, {}], [{}, { meta: { changes: 2 } }, {}], [{}, { meta: {} }, {}], [{}, {}, {}], [{ meta: { changes: 1 } }], []]) {
      expect(await stub({ batch: () => results }).store.commit(fence, waiting())).toBe(false)
    }
  })
})

describe("d1 workflow store signal delivery and cancellation", () => {
  const signal = { id: "s1", instanceId: "wf1", name: "approved", payload: { by: "x" } }

  it("batches insert, consume and wake and reports delivery from the insert's change count", async () => {
    const f = stub({ batch: () => [{ success: true, meta: { changes: 1 } }, {}, {}] })
    expect(await f.store.deliverSignal(signal)).toEqual({ delivered: true, duplicate: false })
    expect(f.batches[0]).toHaveLength(3)
    const [insert, consume, wake] = f.batches[0]!
    expect(insert!.binds).toEqual(["s1", "wf1", "approved", '{"by":"x"}', "wf1", "s1", 0, "wf1"])
    expect(insert!.sql).toContain("NOT EXISTS (SELECT 1 FROM framework_workflow_signals WHERE id=? AND (?=1 OR instance_id=?))")
    expect(consume!.binds).toEqual(["wf1", "wf1", "approved", "wf1", "approved"])
    expect(wake!.binds).toEqual(["approved", "wf1", "approved"])
    expect(f.prepared).toHaveLength(3)
  })

  it("scopes the duplicate check to the instance unless global dedupe is requested, and rejects any other dedupe value", async () => {
    const f = stub({ batch: () => [{ success: true, meta: { changes: 1 } }, {}, {}] })
    await f.store.deliverSignal({ ...signal, dedupe: "global" })
    expect(f.batches[0]![0]!.binds).toEqual(["s1", "wf1", "approved", '{"by":"x"}', "wf1", "s1", 1, "wf1"])
    const g = stub({ batch: () => [{ success: true, meta: { changes: 0 } }], first: () => ({ instance: 1, stored: 1 }) })
    await g.store.deliverSignal({ ...signal, dedupe: "global" })
    expect(g.prepared[3]!.binds).toEqual(["wf1", "s1", 1, "wf1"])
    await f.store.deliverSignal({ ...signal, dedupe: "instance" })
    expect(f.batches[1]![0]!.binds.slice(-2)).toEqual([0, "wf1"])
    await expect(f.store.deliverSignal({ ...signal, dedupe: "globl" as never })).rejects.toThrow('Workflow signal dedupe must be "instance" or "global"')
  })

  it("tells an unknown instance from a duplicate receipt when nothing was inserted", async () => {
    const outcome = async (state: unknown, batchResult: unknown = { success: true, meta: { changes: 0 } }) => {
      const f = stub({ batch: () => [batchResult], first: () => state })
      const result = await f.store.deliverSignal(signal)
      expect(f.prepared[3]!.sql).toBe("SELECT (SELECT 1 FROM framework_workflows WHERE id=?) AS instance,(SELECT 1 FROM framework_workflow_signals WHERE id=? AND (?=1 OR instance_id=?)) AS stored")
      expect(f.prepared[3]!.binds).toEqual(["wf1", "s1", 0, "wf1"])
      return result
    }
    expect(await outcome({ instance: 1, stored: 1 })).toEqual({ delivered: false, duplicate: true })
    expect(await outcome({ instance: 0, stored: 0 })).toEqual({ delivered: false, duplicate: true })
    expect(await outcome({ instance: 1, stored: null })).toEqual({ delivered: false, duplicate: false })
    expect(await outcome({ instance: null, stored: 1 })).toEqual({ delivered: false, duplicate: false })
    expect(await outcome(null)).toEqual({ delivered: false, duplicate: false })
    expect(await outcome({ instance: 1, stored: 1 }, {})).toEqual({ delivered: false, duplicate: true })
    expect(await outcome({ instance: 1, stored: 1 }, { meta: { changes: 2 } })).toEqual({ delivered: false, duplicate: true })
    const none = stub({ batch: () => [], first: () => ({ instance: 1, stored: 1 }) })
    expect(await none.store.deliverSignal(signal)).toEqual({ delivered: false, duplicate: true })
  })

  it("cancels only when exactly one live row changed, in one batch with the close of the pending receipts", async () => {
    for (const [result, expected] of [[{ success: true, meta: { changes: 1 } }, true], [{ success: true, meta: { changes: 0 } }, false], [{ success: true, meta: {} }, false], [{ success: true }, false]] as const) {
      const f = stub({ batch: () => [result, { success: true, meta: { changes: 0 } }] })
      expect(await f.store.cancel("wf1")).toBe(expected)
      expect(f.prepared[0]!.binds).toEqual(["wf1"])
      expect(f.batches).toHaveLength(1)
      // The close of the pending receipts, then the cascade over the descendants: the status update of every live descendant and the close of the cancelled ones' receipts.
      expect(f.batches[0]).toEqual(f.prepared.slice(0, 4))
      expect(f.prepared[2]!.binds).toEqual(["wf1", "wf1"])
      expect(f.prepared[3]!.binds).toEqual(["wf1", "wf1"])
    }
  })

  it("closes the pending receipts in the cancelling batch only for an instance that ended, and only when the cancel changed a row", async () => {
    const f = stub({ batch: () => [{ success: true, meta: { changes: 1 } }, { success: true }] })
    await f.store.cancel("wf1")
    const [, close] = f.prepared
    expect(close!.sql).toBe(`UPDATE framework_workflow_signals SET closed_at_ms=${NOW},closed_reason=? WHERE changes()=1 AND instance_id=? AND consumed_at_ms IS NULL AND closed_at_ms IS NULL AND EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND status IN ('succeeded','failed','cancelled','compensation_failed'))`)
    expect(close!.binds).toEqual(["cancelled", "wf1", "wf1"])
  })

  it("commits a terminal transition as one batch with the close of the pending receipts, and a live one as a single statement", async () => {
    const reasons: Array<[string, string | null]> = [["succeeded", "terminal"], ["failed", "terminal"], ["compensation_failed", "terminal"], ["cancelled", "cancelled"], ["pending", null], ["waiting", null], ["compensating", null]]
    for (const [status, reason] of reasons) {
      const f = stub({ batch: () => [{ success: true, meta: { changes: 1 } }, { success: true }] })
      expect(await f.store.commit(fence, instance({ status: status as never, ...(status === "waiting" ? { wakeAt: new Date(9_000) } : {}) })), status).toBe(true)
      const cascades = ["failed", "compensation_failed", "cancelled", "compensating"].includes(status)
      if (reason === null && !cascades) { expect(f.batches, status).toEqual([]); expect(f.prepared, status).toHaveLength(1) } else if (reason === null) {
        // Compensating ends the parent's work without ending the instance: one batch, the update and the cascade over its descendants.
        expect(f.batches[0], status).toEqual(f.prepared)
        expect(f.prepared, status).toHaveLength(3)
      } else {
        expect(f.batches, status).toHaveLength(1)
        const [update, close] = f.prepared
        expect(f.batches[0], status).toEqual(cascades ? f.prepared : [update, close])
        expect(f.prepared, status).toHaveLength(cascades ? 4 : 2)
        expect(close!.sql, status).toBe(`UPDATE framework_workflow_signals SET closed_at_ms=${NOW},closed_reason=? WHERE changes()=1 AND instance_id=? AND consumed_at_ms IS NULL AND closed_at_ms IS NULL AND EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND status IN ('succeeded','failed','cancelled','compensation_failed'))`)
        expect(close!.binds, status).toEqual([reason, "wf1", "wf1"])
      }
    }
    // The fenced update decides: a batch whose update changed nothing is a rejected commit.
    for (const [changes, expected] of [[1, true], [0, false], [2, false]] as const) expect(await stub({ batch: () => [{ success: true, meta: { changes } }, { success: true }] }).store.commit(fence, instance({ status: "succeeded" as never }))).toBe(expected)
  })

  it("treats a batch result without a change count as a rejected commit or cancel", async () => {
    for (const results of [[], [{ success: true }], [{ success: true, meta: {} }]]) {
      expect(await stub({ batch: () => results }).store.commit(fence, instance({ status: "succeeded" as never }))).toBe(false)
      expect(await stub({ batch: () => results }).store.cancel("wf1")).toBe(false)
    }
  })

  it("prunes closed receipts first, then consumed ones that no instance still resumes from, under one shared limit", async () => {
    const f = stub({ run: (sql) => ({ success: true, meta: { changes: sql.includes("closed_at_ms") ? 3 : 2 } }) })
    expect(await f.store.prune({ olderThanMs: 2 * 86_400_000, limit: 10 })).toEqual({ deleted: 5 })
    const [closed, consumed] = f.prepared
    expect(closed!.sql).toBe(`DELETE FROM framework_workflow_signals WHERE seq IN (SELECT s.seq FROM framework_workflow_signals s WHERE s.closed_at_ms<${NOW}-? ORDER BY s.closed_at_ms,s.seq LIMIT ?)`)
    expect(closed!.binds).toEqual([172_800_000, 10])
    expect(consumed!.sql).toBe(`DELETE FROM framework_workflow_signals WHERE seq IN (SELECT s.seq FROM framework_workflow_signals s WHERE s.consumed_at_ms<${NOW}-? AND NOT EXISTS (SELECT 1 FROM framework_workflows w WHERE w.id=s.instance_id AND w.resume_signal_id=s.id) ORDER BY s.consumed_at_ms,s.seq LIMIT ?)`)
    expect(consumed!.binds).toEqual([172_800_000, 7])
    // A full closed batch leaves nothing for the consumed receipts; a missing change count is zero.
    const full = stub({ run: () => ({ success: true, meta: { changes: 4 } }) })
    expect(await full.store.prune({ olderThanMs: 2 * 86_400_000, limit: 4 })).toEqual({ deleted: 4 })
    expect(full.prepared).toHaveLength(1)
    expect(await stub({ run: () => ({ success: true }) }).store.prune({ olderThanMs: 2 * 86_400_000 })).toEqual({ deleted: 0 })
    await expect(f.store.prune({ olderThanMs: 1_000 })).rejects.toThrow("at least")
  })

  it("starts an instance with durable variables and reads it back", async () => {
    const f = stub({ first: () => baseRow })
    const started = await f.store.start({ id: "wf1", workflowType: "order", workflowVersion: 2, executionScope: { kind: "system", systemKey: "framework" } as never, initialStep: "reserve", variables: { n: 1 } })
    expect(started.id).toBe("wf1")
    expect(f.prepared[0]!.binds).toEqual(["wf1", "order", 2, '{"kind":"system","systemKey":"framework"}', "reserve", '{"n":1}'])
    expect(f.prepared[1]!.binds).toEqual(["wf1"])
  })
})
