import { expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { settleWorkflowChildren, workflowChildId, MIN_WORKFLOW_INSTANCE_RETENTION_MS, type WorkflowChildStore, type WorkflowInstanceRetentionPort, type WorkflowStore } from "@xonava/core/workflow"
import { applyWorkflowStep } from "@xonava/core/workflow"
import { workflowFence } from "../../src/fence-fixtures"
import { spawn, startWithAuthority } from "./workflowChildren.js"

/**
 * Workflow instance retention on a real database (docs/spec/workflow.md, "Retention"): finished instances past the window are deleted with
 * their signal receipts; live instances, young instances and the children a live parent still replays are kept; a tree goes from the leaves up;
 * a window under the minimum, a forged window and a bad limit are refused with nothing deleted; overlapping prunes delete each instance once.
 */
export interface WorkflowInstanceRetentionHarness {
  readonly store: WorkflowStore & WorkflowChildStore & WorkflowInstanceRetentionPort
  /** Moves `updated_at` of these instances `ageMs` into the past of the database clock. */
  age(ids: readonly string[], ageMs: number): Promise<void>
  /** The ids among these that still exist as rows. */
  existing(ids: readonly string[]): Promise<string[]>
  /** The number of signal receipt rows of these instances. */
  receipts(ids: readonly string[]): Promise<number>
  /** Deletes every instance (and its signals) whose id contains `prefix`. */
  cleanup(prefix: string): Promise<void>
}

const DAY = 24 * 60 * 60 * 1000
const WINDOW = 2 * DAY
const AGED = 3 * DAY

/** Claims in ONE call (a claim takes every due instance) and runs each of `ids` to the end in its own fenced commit. */
async function finish(store: WorkflowStore, ids: readonly string[], failing: readonly string[] = []): Promise<void> {
  const claims = await store.claimDue({ workerId: "retention", limit: 1000, leaseDurationMs: 60_000 })
  for (const id of [...ids, ...failing]) {
    const found = claims.find((entry) => entry.instance.id === id)
    expect(found, `claim ${id}`).toBeDefined()
    const fence = { instanceId: id, fence: workflowFence(id, "retention", found!.fence.token), revision: found!.instance.revision }
    expect(await store.commit(fence, applyWorkflowStep(found!.instance, failing.includes(id) ? { kind: "fail", error: "retention" } : { kind: "complete" }, new Date()))).toBe(true)
  }
}

export function registerWorkflowInstanceRetentionTests(getHarness: () => WorkflowInstanceRetentionHarness, prefix: string): void {
  it("deletes finished instances past the window with their receipts, and keeps live and young ones", async () => {
    const harness = getHarness()
    const { store } = harness
    const done = `${prefix}-done`, failed = `${prefix}-failed`, cancelled = `${prefix}-cancelled`, live = `${prefix}-live`, young = `${prefix}-young`
    for (const id of [done, failed, cancelled, live, young]) await startWithAuthority(store, id)
    await finish(store, [done, young], [failed])
    expect(await store.cancel(cancelled)).toBe(true)
    // Receipts of the finished instances close with them; deliveries to a live instance stay pending.
    expect(await store.deliverSignal({ id: `${live}-s`, instanceId: live, name: "go", payload: {} })).toMatchObject({ delivered: true })
    const ids = [done, failed, cancelled, live, young]
    await harness.age([done, failed, cancelled, live], AGED)
    const result = await store.pruneInstances({ olderThanMs: WINDOW })
    expect(result.deleted).toBeGreaterThanOrEqual(3)
    expect((await harness.existing(ids)).sort()).toEqual([live, young].sort())
    expect(await harness.receipts([live])).toBe(1)
    expect(await store.get(done)).toBeNull()
  })

  it("stops at the limit, and a later call takes the rest", async () => {
    const harness = getHarness()
    const { store } = harness
    const ids = [0, 1, 2, 3, 4].map((index) => `${prefix}-limit${index}`)
    for (const id of ids) await startWithAuthority(store, id)
    await finish(store, ids)
    await harness.age(ids, AGED)
    let total = 0
    for (let call = 0; call < 20 && (await harness.existing(ids)).length > 0; call++) {
      const { deleted } = await store.pruneInstances({ olderThanMs: WINDOW, limit: 2 })
      expect(deleted).toBeLessThanOrEqual(2)
      total += deleted
    }
    expect(await harness.existing(ids)).toEqual([])
    expect(total).toBeGreaterThanOrEqual(5)
  })

  it("keeps the children of a live parent, then removes a finished tree from the leaves up", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-tree`
    await spawn(store, id, ["a", "b"])
    const a = workflowChildId(id, "a"), b = workflowChildId(id, "b")
    await finish(store, [a, b])
    await settleWorkflowChildren(store, { limit: 1000 })
    const all = [id, a, b]
    await harness.age(all, AGED)
    // The parent is live (it replays its steps and must still find its children): neither it nor its children go.
    await store.pruneInstances({ olderThanMs: WINDOW })
    expect((await harness.existing(all)).sort()).toEqual([...all].sort())
    // Once the parent is finished, children go first and the parent only after they are gone.
    expect(await store.cancel(id)).toBe(true)
    await harness.age(all, AGED)
    const first = await store.pruneInstances({ olderThanMs: WINDOW })
    expect(first.deleted).toBeGreaterThanOrEqual(2)
    expect(await harness.existing(all)).toEqual([id])
    await store.pruneInstances({ olderThanMs: WINDOW })
    expect(await harness.existing(all)).toEqual([])
  })

  it("keeps a finished child while its parent is live, however old both are", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-orphan-guard`
    await spawn(store, id, ["a"])
    const a = workflowChildId(id, "a")
    await finish(store, [a])
    await harness.age([id, a], AGED)
    // The child is finished but its parent is live: nothing may be deleted, and the parent (live) is untouched.
    await store.pruneInstances({ olderThanMs: WINDOW })
    expect((await harness.existing([id, a])).sort()).toEqual([id, a].sort())
  })

  it("refuses a window under the minimum, a non-integer window and a bad limit, deleting nothing", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-refused`
    await startWithAuthority(store, id)
    await finish(store, [id])
    await harness.age([id], AGED)
    for (const olderThanMs of [MIN_WORKFLOW_INSTANCE_RETENTION_MS - 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await expect(store.pruneInstances({ olderThanMs })).rejects.toBeInstanceOf(ConfigurationError)
    for (const limit of [0, -1, 1.5, 10_001]) await expect(store.pruneInstances({ olderThanMs: WINDOW, limit })).rejects.toBeInstanceOf(ConfigurationError)
    expect(await harness.existing([id])).toEqual([id])
    // A spread copy or a JSON round trip of a request is just a request: the same validation applies.
    await expect(store.pruneInstances(JSON.parse(JSON.stringify({ olderThanMs: 1000 })))).rejects.toBeInstanceOf(ConfigurationError)
    await expect(store.pruneInstances({ ...{ olderThanMs: WINDOW }, limit: "5" as never })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("lets overlapping prunes delete each instance exactly once", async () => {
    const harness = getHarness()
    const { store } = harness
    const ids = Array.from({ length: 12 }, (_, index) => `${prefix}-overlap${index}`)
    for (const id of ids) await startWithAuthority(store, id)
    await finish(store, ids)
    await harness.age(ids, AGED)
    const results = await Promise.all([1, 2, 3, 4].map(() => store.pruneInstances({ olderThanMs: WINDOW, limit: 4 })))
    const remaining = (await harness.existing(ids)).length
    expect(results.reduce((sum, result) => sum + result.deleted, 0)).toBeGreaterThanOrEqual(ids.length - remaining)
    for (let call = 0; call < 5 && (await harness.existing(ids)).length > 0; call++) await store.pruneInstances({ olderThanMs: WINDOW, limit: 4 })
    expect(await harness.existing(ids)).toEqual([])
  })
}
