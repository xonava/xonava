import { expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { applyWorkflowStep, completeCompensation, MIN_WORKFLOW_SIGNAL_RETENTION_MS, type WorkflowInstance, type WorkflowSignalRetentionPort, type WorkflowStore } from "@xonava/core/workflow"
import { claim, startInstance } from "./workflowSignalBuffering.js"

/**
 * Closed signal receipts on a real database (docs/spec/workflow.md, "Terminal and cancelled instances"): the pending receipts of an
 * instance that becomes terminal or is cancelled are closed in the same atomic step as the transition (never consumed), receipts of live
 * instances stay pending, a delivery that races the end of an instance is either closed with it or stores nothing, and the retention
 * prune deletes settled receipts (closed, or consumed) past a window while keeping pending ones and the receipt a live step resumed from.
 */

export interface ClosingReceipt {
  readonly id: string
  readonly instanceId: string
  readonly name: string
  readonly seq: number
  readonly consumed: boolean
  /** `closed_reason` ('terminal' | 'cancelled'), or null while the receipt is not closed. */
  readonly closedReason: string | null
  /** Whether `closed_at` is set (it must be exactly when `closedReason` is). */
  readonly closed: boolean
}

export interface SignalClosingHarness {
  readonly store: WorkflowStore & WorkflowSignalRetentionPort
  /** Race iterations at scale 1 (default 40). */
  readonly raceRuns?: number
  /** The receipts of these instances in delivery (seq) order, read straight from the database. */
  receipts(instanceIds: readonly string[]): Promise<ClosingReceipt[]>
  /** Moves the closing (or consumption) time of one receipt `ageMs` into the past of the database clock. */
  age(instanceId: string, signalId: string, field: "closed" | "consumed", ageMs: number): Promise<void>
}

const DAY = 24 * 60 * 60 * 1000
const WINDOW = 2 * DAY
const summary = (rows: readonly ClosingReceipt[]) => rows.map((row) => `${row.id}:${row.consumed ? "consumed" : row.closed ? `closed(${row.closedReason})` : "pending"}`)
const complete = (instance: WorkflowInstance): WorkflowInstance => applyWorkflowStep(instance, { kind: "complete" }, new Date())
const waitFor = (instance: WorkflowInstance, signal: string): WorkflowInstance => applyWorkflowStep(instance, { kind: "wait", signal }, new Date())

/** Starts an instance, claims it and returns its claim and fence. */
async function running(store: WorkflowStore, id: string, workerId = "closing") {
  await startInstance(store, id)
  return claim(store, id, workerId)
}
/** An instance parked in a wait for `signal` (no pending receipt of that name, so it stays waiting). */
async function waiting(store: WorkflowStore, id: string, signal: string) {
  const { claim: claimed, fence } = await running(store, id)
  expect(await store.commit(fence, waitFor(claimed.instance, signal))).toBe(true)
  return (await store.get(id))!
}

/** Registers the tests; `getHarness` is called lazily, once per test. */
export function registerWorkflowSignalClosingTests(getHarness: () => SignalClosingHarness, prefix: string): void {
  it("closes the pending receipts of an instance that completes, in the commit that completes it", async () => {
    const { store, receipts } = getHarness()
    const id = `${prefix}-complete`
    const { claim: claimed, fence } = await running(store, id)
    for (const [sig, name] of [["a", "go"], ["b", "go"], ["c", "other"]] as const) expect(await store.deliverSignal({ id: `${id}-${sig}`, instanceId: id, name, payload: { sig } })).toEqual({ delivered: true, duplicate: false })
    expect(summary(await receipts([id]))).toEqual([`${id}-a:pending`, `${id}-b:pending`, `${id}-c:pending`])
    expect(await store.commit(fence, complete(claimed.instance))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "succeeded" })
    expect(summary(await receipts([id]))).toEqual([`${id}-a:closed(terminal)`, `${id}-b:closed(terminal)`, `${id}-c:closed(terminal)`])
    expect((await receipts([id])).every((row) => row.closed && !row.consumed)).toBe(true)
    // Closing deletes nothing: the receipts stay readable, and the ids still deduplicate.
    expect(await store.getSignalById!(id, `${id}-a`)).toMatchObject({ id: `${id}-a`, name: "go", payload: { sig: "a" } })
    expect(await store.deliverSignal({ id: `${id}-a`, instanceId: id, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: `${id}-late`, instanceId: id, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: false })
    expect(summary(await receipts([id]))).toHaveLength(3)
  })

  it("closes them as terminal when the instance fails, and leaves other instances' receipts alone", async () => {
    const { store, receipts } = getHarness()
    const failing = `${prefix}-failing`
    const bystander = `${prefix}-bystander`
    await startInstance(store, bystander)
    await store.deliverSignal({ id: `${bystander}-a`, instanceId: bystander, name: "go", payload: {} })
    const { claim: claimed, fence } = await running(store, failing, "closing-fail")
    await store.deliverSignal({ id: `${failing}-a`, instanceId: failing, name: "go", payload: {} })
    expect(await store.commit(fence, applyWorkflowStep(claimed.instance, { kind: "fail", error: "boom" }, new Date()))).toBe(true)
    expect(await store.get(failing)).toMatchObject({ status: "failed" })
    expect(summary(await receipts([failing, bystander]))).toEqual([`${bystander}-a:pending`, `${failing}-a:closed(terminal)`])
    // A fenced commit that is rejected closes nothing.
    expect(await store.commit(fence, complete(claimed.instance))).toBe(false)
    expect(summary(await receipts([bystander]))).toEqual([`${bystander}-a:pending`])
  })

  it("never closes a consumed receipt, and keeps pending receipts of a live instance pending", async () => {
    const { store, receipts } = getHarness()
    const id = `${prefix}-consumed`
    await waiting(store, id, "go")
    expect(await store.deliverSignal({ id: `${id}-1`, instanceId: id, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-1` })
    // A receipt that waits for a later name, while the instance is alive: pending, not closed.
    await store.deliverSignal({ id: `${id}-2`, instanceId: id, name: "later", payload: {} })
    const second = await claim(store, id, "closing-2")
    expect(summary(await receipts([id]))).toEqual([`${id}-1:consumed`, `${id}-2:pending`])
    expect(await store.commit(second.fence, complete(second.claim.instance))).toBe(true)
    expect(summary(await receipts([id]))).toEqual([`${id}-1:consumed`, `${id}-2:closed(terminal)`])
    const rows = await receipts([id])
    expect(rows[0]).toMatchObject({ consumed: true, closed: false, closedReason: null })
  })

  it("closes the pending receipts of a cancelled instance as cancelled, and not while it still compensates", async () => {
    const { store, receipts } = getHarness()
    const plain = `${prefix}-cancel`
    await waiting(store, plain, "approve")
    await store.deliverSignal({ id: `${plain}-a`, instanceId: plain, name: "other", payload: {} })
    expect(await store.cancel(plain)).toBe(true)
    expect(await store.get(plain)).toMatchObject({ status: "cancelled", outcome: "cancelled" })
    expect(summary(await receipts([plain]))).toEqual([`${plain}-a:closed(cancelled)`])
    expect(await store.cancel(plain), "cancelling an ended instance is a no-op").toBe(false)
    expect(summary(await receipts([plain]))).toEqual([`${plain}-a:closed(cancelled)`])
    expect(await store.deliverSignal({ id: `${plain}-b`, instanceId: plain, name: "other", payload: {} })).toEqual({ delivered: false, duplicate: false })

    // An instance with compensation to run is not ended yet: its receipts stay pending until the compensation finishes.
    const compensating = `${prefix}-compensate`
    const { claim: claimed, fence } = await running(store, compensating, "closing-comp")
    expect(await store.commit(fence, applyWorkflowStep(claimed.instance, { kind: "next", step: "pay", compensation: "refund" }, new Date()))).toBe(true)
    await store.deliverSignal({ id: `${compensating}-a`, instanceId: compensating, name: "other", payload: {} })
    expect(await store.cancel(compensating)).toBe(true)
    expect(await store.get(compensating)).toMatchObject({ status: "compensating" })
    expect(summary(await receipts([compensating]))).toEqual([`${compensating}-a:pending`])
    await store.deliverSignal({ id: `${compensating}-b`, instanceId: compensating, name: "other", payload: {} })
    const comp = await claim(store, compensating, "closing-comp-2")
    expect(await store.commit(comp.fence, completeCompensation(comp.claim.instance, new Date()))).toBe(true)
    expect(await store.get(compensating)).toMatchObject({ status: "cancelled" })
    expect(summary(await receipts([compensating]))).toEqual([`${compensating}-a:closed(cancelled)`, `${compensating}-b:closed(cancelled)`])
  })

  it("closes a receipt delivered while the instance ends, or stores nothing: no open receipt is left on an ended instance", async () => {
    const { store, receipts, raceRuns = 40 } = getHarness()
    let closedWithIt = 0
    let refused = 0
    for (let run = 0; run < raceRuns; run++) {
      const completing = `${prefix}-race-c${run}`
      const { claim: claimed, fence } = await running(store, completing, `closing-race-${run}`)
      const [delivery] = await Promise.all([
        store.deliverSignal({ id: `${completing}-sig`, instanceId: completing, name: "go", payload: {} }),
        store.commit(fence, complete(claimed.instance)).then((accepted) => expect(accepted).toBe(true)),
      ])
      const rows = await receipts([completing])
      if (delivery.delivered) { closedWithIt++; expect(summary(rows), `completing run ${run}`).toEqual([`${completing}-sig:closed(terminal)`]) } else { refused++; expect(rows, `completing run ${run}`).toEqual([]) }

      const cancelling = `${prefix}-race-x${run}`
      await waiting(store, cancelling, "never")
      const [cancelDelivery, cancelled] = await Promise.all([
        store.deliverSignal({ id: `${cancelling}-sig`, instanceId: cancelling, name: "other", payload: {} }),
        store.cancel(cancelling),
      ])
      expect(cancelled).toBe(true)
      const cancelRows = await receipts([cancelling])
      if (cancelDelivery.delivered) { closedWithIt++; expect(summary(cancelRows), `cancelling run ${run}`).toEqual([`${cancelling}-sig:closed(cancelled)`]) } else { refused++; expect(cancelRows, `cancelling run ${run}`).toEqual([]) }
    }
    // Both orders happen (the database is free to pick either); what is fixed is that neither leaves an open receipt behind.
    process.stderr.write(`[${prefix}] closing races: closed-with-instance=${closedWithIt} refused-after-end=${refused} of ${raceRuns * 2}\n`)
    expect(closedWithIt + refused).toBe(raceRuns * 2)
  })

  it("prunes closed receipts and consumed receipts past the window, and keeps pending receipts and a live step's resume receipt", async () => {
    const { store, receipts, age } = getHarness()
    const done = `${prefix}-prune-done`
    const live = `${prefix}-prune-live`
    // An ended instance with a consumed receipt and two closed ones.
    await waiting(store, done, "go")
    await store.deliverSignal({ id: `${done}-consumed`, instanceId: done, name: "go", payload: {} })
    await store.deliverSignal({ id: `${done}-x`, instanceId: done, name: "other", payload: {} })
    await store.deliverSignal({ id: `${done}-y`, instanceId: done, name: "other", payload: {} })
    const end = await claim(store, done, "closing-prune")
    expect(await store.commit(end.fence, complete(end.claim.instance))).toBe(true)
    // A live instance: a consumed receipt that is its step's resume receipt, an older consumed one, and a pending one.
    await waiting(store, live, "go")
    await store.deliverSignal({ id: `${live}-old`, instanceId: live, name: "go", payload: {} })
    const first = await claim(store, live, "closing-live-1")
    expect(await store.commit(first.fence, waitFor(first.claim.instance, "go"))).toBe(true)
    await store.deliverSignal({ id: `${live}-resume`, instanceId: live, name: "go", payload: {} })
    await store.deliverSignal({ id: `${live}-pending`, instanceId: live, name: "later", payload: {} })
    expect(await store.get(live)).toMatchObject({ status: "pending", resumeSignalId: `${live}-resume` })
    expect(summary(await receipts([done, live]))).toEqual([`${done}-consumed:consumed`, `${done}-x:closed(terminal)`, `${done}-y:closed(terminal)`, `${live}-old:consumed`, `${live}-resume:consumed`, `${live}-pending:pending`])

    // Nothing is old enough yet.
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 0 })
    await age(done, `${done}-consumed`, "consumed", 3 * DAY)
    await age(done, `${done}-x`, "closed", 3 * DAY)
    await age(done, `${done}-y`, "closed", 1 * DAY)
    await age(live, `${live}-old`, "consumed", 3 * DAY)
    await age(live, `${live}-resume`, "consumed", 3 * DAY)
    // The limit is shared by both kinds: closed receipts go first (done-x), then the oldest consumed one (done-consumed).
    expect(await store.prune({ olderThanMs: WINDOW, limit: 2 })).toEqual({ deleted: 2 })
    expect(summary(await receipts([done, live]))).toEqual([`${done}-y:closed(terminal)`, `${live}-old:consumed`, `${live}-resume:consumed`, `${live}-pending:pending`])
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 1 })
    // What stays: a closed receipt inside the window, the live step's resume receipt (old, but still referenced), and the pending receipt.
    expect(summary(await receipts([done, live]))).toEqual([`${done}-y:closed(terminal)`, `${live}-resume:consumed`, `${live}-pending:pending`])
    expect(await store.getSignalById!(live, `${live}-resume`)).toMatchObject({ id: `${live}-resume` })
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 0 })
    // Once the step moves on, the receipt is no longer referenced and goes with the next prune; the id is free again.
    const next = await claim(store, live, "closing-live-2")
    expect(await store.commit(next.fence, applyWorkflowStep(next.claim.instance, { kind: "next", step: "after" }, new Date()))).toBe(true)
    expect(await store.get(live)).toMatchObject({ resumeSignalId: null })
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 1 })
    expect(summary(await receipts([done, live]))).toEqual([`${done}-y:closed(terminal)`, `${live}-pending:pending`])
    expect(await store.deliverSignal({ id: `${live}-resume`, instanceId: live, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    await age(done, `${done}-y`, "closed", 5 * DAY)
    expect(await store.prune({ olderThanMs: WINDOW })).toEqual({ deleted: 1 })
  })

  it("refuses a prune window or limit the port does not allow", async () => {
    const { store } = getHarness()
    for (const olderThanMs of [0, 1, MIN_WORKFLOW_SIGNAL_RETENTION_MS - 1, 1.5, Number.NaN]) await expect(store.prune({ olderThanMs })).rejects.toBeInstanceOf(ConfigurationError)
    for (const limit of [0, -1, 1.5, 10_001]) await expect(store.prune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS, limit })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(store.prune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS, limit: 1 })).resolves.toMatchObject({ deleted: expect.any(Number) })
  })
}
