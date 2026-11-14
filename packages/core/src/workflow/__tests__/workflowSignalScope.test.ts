import { describe, expect, it } from "vitest"
import { ManualClock, MemoryWorkflowStore, signalLedgerViolations, signalKey } from "../../__tests__/differential/workflowFixtures"
import { WorkflowDefinitionError } from "../workflowErrors"
import { resolveWorkflowSignalDedupe } from "../store"

// Per-instance signal identity (docs/spec/workflow.md, "Signals"): the receipt key is (instance, id); the instance belongs to one
// execution scope, so the same id in two tenants is two receipts. `dedupe: "global"` is the explicit opt-in to one id per store.
const tenant = (tenantId: string) => ({ kind: "tenant", tenantId }) as never

async function setup(instances: Record<string, string>) {
  const store = new MemoryWorkflowStore(new ManualClock())
  for (const [id, tenantId] of Object.entries(instances)) {
    await store.start({ id, workflowType: "order", workflowVersion: 1, executionScope: tenant(tenantId), initialStep: "a", variables: {} })
  }
  return store
}
const sig = (id: string, instanceId: string, extra: Record<string, unknown> = {}) => ({ id, instanceId, name: "go", payload: {}, ...extra })

describe("workflow signal scope: store contract", () => {
  it("delivers the same signal id to two instances", async () => {
    const store = await setup({ a: "t1", b: "t1" })
    expect(await store.deliverSignal(sig("s", "a"))).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal(sig("s", "b"))).toEqual({ delivered: true, duplicate: false })
    expect(store.receipts.map((receipt) => [receipt.instanceId, receipt.id])).toEqual([["a", "s"], ["b", "s"]])
    expect(await store.getSignalById("a", "s")).toMatchObject({ instanceId: "a" })
    expect(await store.getSignalById("b", "s")).toMatchObject({ instanceId: "b" })
    expect(signalLedgerViolations(store.ledger())).toEqual([])
  })

  it("dedupes the same signal id twice on one instance, with or without the explicit instance value", async () => {
    const store = await setup({ a: "t1" })
    expect(await store.deliverSignal(sig("s", "a"))).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal(sig("s", "a"))).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal(sig("s", "a", { dedupe: "instance" }))).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal(sig("s", "a", { dedupe: "global" }))).toEqual({ delivered: false, duplicate: true })
    expect(store.receipts).toHaveLength(1)
  })

  it("delivers the same signal id across two tenants", async () => {
    const store = await setup({ a: "tenant-1", b: "tenant-2" })
    expect(await store.deliverSignal(sig("s", "a"))).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal(sig("s", "b"))).toEqual({ delivered: true, duplicate: false })
    expect(store.receipts).toHaveLength(2)
  })

  it("consumes per instance: waking one instance does not consume the other's receipt of the same id", async () => {
    const store = await setup({ a: "t1", b: "t1" })
    for (const id of ["a", "b"]) {
      const row = store.rows.get(id)!
      store.rows.set(id, { ...row, status: "waiting", waitingSignal: "go", wakeAt: null })
    }
    await store.deliverSignal(sig("s", "a"))
    expect(store.rows.get("a")).toMatchObject({ status: "pending", resumeSignalId: "s" })
    expect(store.rows.get("b")).toMatchObject({ status: "waiting" })
    await store.deliverSignal(sig("s", "b"))
    expect(store.rows.get("b")).toMatchObject({ status: "pending", resumeSignalId: "s" })
    expect([...store.consumed.keys()].sort()).toEqual([signalKey({ instanceId: "a", id: "s" }), signalKey({ instanceId: "b", id: "s" })])
    expect(signalLedgerViolations(store.ledger())).toEqual([])
  })

  it("global dedupe drops an id already stored for another instance or tenant", async () => {
    const store = await setup({ a: "tenant-1", b: "tenant-2" })
    expect(await store.deliverSignal(sig("s", "a", { dedupe: "global" }))).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal(sig("s", "b", { dedupe: "global" }))).toEqual({ delivered: false, duplicate: true })
    expect(store.receipts).toHaveLength(1)
    // The opt-in is per delivery: a default delivery of the same id to the other instance is still a separate receipt.
    expect(await store.deliverSignal(sig("s", "b"))).toEqual({ delivered: true, duplicate: false })
  })

  it("an unknown instance is never a duplicate, whatever the dedupe", async () => {
    const store = await setup({ a: "t1" })
    await store.deliverSignal(sig("s", "a"))
    expect(await store.deliverSignal(sig("s", "ghost", { dedupe: "global" }))).toEqual({ delivered: false, duplicate: false })
  })
})

describe("resolveWorkflowSignalDedupe", () => {
  it("defaults to instance and accepts the two values", () => {
    expect(resolveWorkflowSignalDedupe(undefined)).toBe("instance")
    expect(resolveWorkflowSignalDedupe("instance")).toBe("instance")
    expect(resolveWorkflowSignalDedupe("global")).toBe("global")
  })
  it.each([null, "", "Global", "tenant", 1, true, {}])("rejects %j", (value) => {
    expect(() => resolveWorkflowSignalDedupe(value)).toThrow(WorkflowDefinitionError)
    expect(() => resolveWorkflowSignalDedupe(value)).toThrow('Workflow signal dedupe must be "instance" or "global"')
  })
})
