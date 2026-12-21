import { afterAll, expect, it } from "vitest"
import {
  applyWorkflowStep, createWorkflowFailure, createWorkflowRegistry, failWorkflowStep, MIN_WORKFLOW_SIGNAL_RETENTION_MS, defineWorkflow, dispatchWorkflows, planWorkflowChildren, settleWorkflowChildren, workflowChildId, workflowChildSignalName,
  type WorkflowChildStartPlan, type WorkflowChildStore, type WorkflowDefinition, type WorkflowInstance, type WorkflowStore,
} from "@xonava/core/workflow"
import { authorityFor } from "./executionAuthority.js"
import { workflowFence } from "../../src/fence-fixtures"
import { claim } from "./workflowSignalBuffering.js"

/**
 * Child workflows on a real database (docs/spec/workflow.md, "Child workflows"): children are inserted in the parent's fenced commit and
 * only then; the stored linkage (parent, key, depth), scope and attenuated authority; admission limits and forged plans fail closed with
 * nothing written; cancelling a parent cancels its live descendants durably in the same transaction (also against a concurrent child commit);
 * the result is delivered once into the parent's signal wait and the parent is resumed with it; settled results are not pruned from under a
 * live step; and the reserved child namespace cannot be used by callers.
 */

export interface ChildRow {
  readonly id: string
  readonly parentId: string | null
  readonly childKey: string | null
  readonly depth: number
  /** Whether the row still awaits settlement (`settle_pending_at` set: from the child's insertion until its result is delivered). */
  readonly settlePending: boolean
}

export interface WorkflowChildrenHarness {
  readonly store: WorkflowStore & WorkflowChildStore
  /** Race iterations at scale 1 (default 30). */
  readonly raceRuns?: number
  /** The linkage columns of these instances, read straight from the database. */
  rows(ids: readonly string[]): Promise<ChildRow[]>
  /** Deletes every instance (and its signals) whose id contains `prefix`, so later suites sharing the database are not handed instances of a workflow type they do not register. */
  cleanup?(prefix: string): Promise<void>
  /** Prunes settled signal receipts older than `olderThanMs` (the SQL retention port; a store without retention omits it and that test is skipped). */
  prune?(olderThanMs: number): Promise<unknown>
  /** Moves the consumption time of one receipt `ageMs` into the past of the database clock. */
  ageConsumed(instanceId: string, signalId: string, ageMs: number): Promise<void>
}

const scope = { kind: "tenant", tenantId: "t1" } as const
const decode = (value: unknown) => value as Record<string, unknown>
const childDefinition: WorkflowDefinition = defineWorkflow({ type: "kid", version: 1, initialStep: "run", decodeVariables: decode, steps: { run: { name: "run", datasource: "d", execute: async () => ({ kind: "complete" as const }) } } })
const definition = (type: string, version: number): WorkflowDefinition | undefined => (type === "kid" && version === 1 ? childDefinition : undefined)
const limits = { maxDepth: 4, maxChildrenPerParent: 8, maxTreeSize: 64 }
const sorted = (rows: readonly ChildRow[]): ChildRow[] => [...rows].sort((left, right) => (left.id < right.id ? -1 : 1))
const DAY = 24 * 60 * 60 * 1000

export async function startWithAuthority(store: WorkflowStore, id: string, workflowType = "kid"): Promise<void> {
  await store.start({ id, workflowType, workflowVersion: 1, executionScope: scope, initialStep: "run", variables: {}, authority: authorityFor(scope, { definitionVersion: 1 }) })
}

async function running(store: WorkflowStore, id: string, workerId = "children") {
  await startWithAuthority(store, id)
  return claim(store, id, workerId)
}

function plans(instance: WorkflowInstance, keys: readonly string[], overrides: { limits?: typeof limits } = {}): readonly WorkflowChildStartPlan[] {
  return planWorkflowChildren({
    parent: instance, parentAuthority: instance.authority!, children: keys.map((key) => ({ key, workflowType: "kid", workflowVersion: 1, variables: { key } })),
    limits: overrides.limits ?? limits, definition, now: new Date(),
  })
}
const waitForChild = (instance: WorkflowInstance, key: string): WorkflowInstance => applyWorkflowStep(instance, { kind: "wait", signal: workflowChildSignalName(key) }, new Date())

/** Starts a parent, claims it and commits a wait for `key` with children `keys` (the first one is waited for). */
export async function spawn(store: WorkflowStore & WorkflowChildStore, id: string, keys: readonly string[], overrides: { limits?: typeof limits } = {}) {
  const { claim: claimed, fence } = await running(store, id)
  expect(await store.commitWithChildren(fence, waitForChild(claimed.instance, keys[0]!), plans(claimed.instance, keys, overrides))).toBe(true)
  return claimed
}

/** Claims `id` (and, harmlessly, other due ones) and runs it to completion in a fenced commit. */
export async function finish(store: WorkflowStore, id: string, kind: "complete" | "fail" = "complete") {
  const { claim: claimed, fence } = await claim(store, id, "children-child")
  expect(await store.commit(fence, applyWorkflowStep(claimed.instance, kind === "complete" ? { kind: "complete" } : { kind: "fail", error: "child broke" }, new Date()))).toBe(true)
}

/** Claims several instances in ONE claim call (a claim takes every due instance up to its limit) and returns each claim with its fence. */
async function claimAll(store: WorkflowStore, ids: readonly string[], workerId: string) {
  const claims = await store.claimDue({ workerId, limit: 1000, leaseDurationMs: 60_000 })
  return Object.fromEntries(ids.map((id) => {
    const found = claims.find((entry) => entry.instance.id === id)
    expect(found, `claim ${id}`).toBeDefined()
    return [id, { claim: found!, fence: { instanceId: id, fence: workflowFence(id, workerId, found!.fence.token), revision: found!.instance.revision } }]
  }))
}

const statusOf = async (store: WorkflowStore, id: string) => (await store.get(id))?.status

/** Registers the tests; `getHarness` is called lazily, once per test. */
export function registerWorkflowChildrenTests(getHarness: () => WorkflowChildrenHarness, prefix: string): void {
  afterAll(async () => { await getHarness().cleanup?.(prefix) })

  it("inserts the children in the parent's commit: linked to the parent, one level deeper, in its scope, with authority derived from the parent's", async () => {
    const { store, rows } = getHarness()
    const id = `${prefix}-start`
    const parent = await spawn(store, id, ["a", "b"])
    const a = workflowChildId(id, "a")
    const b = workflowChildId(id, "b")
    expect(await store.get(id)).toMatchObject({ status: "waiting", waitingSignal: "workflow.child.a", parentId: null, depth: 0 })
    expect(await store.get(a)).toMatchObject({ id: a, status: "pending", parentId: id, childKey: "a", depth: 1, workflowType: "kid", currentStep: "run", executionScope: scope, variables: { key: "a" } })
    const child = (await store.get(b))!
    expect(child.authority!.causation).toEqual({ kind: "workflow", workflowId: id })
    expect(child.authority!.scope).toEqual(parent.instance.authority!.scope)
    expect(child.authority!.provenance).toEqual(parent.instance.authority!.provenance)
    expect(sorted(await rows([id, a, b]))).toEqual(sorted([
      { id, parentId: null, childKey: null, depth: 0, settlePending: false },
      { id: a, parentId: id, childKey: "a", depth: 1, settlePending: true },
      { id: b, parentId: id, childKey: "b", depth: 1, settlePending: true },
    ]))
    expect((await store.listChildren(id, 10)).map((row) => row.childKey)).toEqual(["a", "b"])
    expect(await store.listChildren(id, 1)).toHaveLength(1)
    expect(await store.listChildren(a, 10)).toEqual([])
  })

  it("starts no child when the parent's commit is refused: stale fence, stale revision, lost lease", async () => {
    const { store } = getHarness()
    const id = `${prefix}-stale`
    const { claim: claimed, fence } = await running(store, id, "children-stale")
    const next = waitForChild(claimed.instance, "a")
    const planned = plans(claimed.instance, ["a"])
    expect(await store.commitWithChildren({ ...fence, revision: fence.revision + 1 }, next, planned)).toBe(false)
    expect(await store.commitWithChildren({ ...fence, fence: { ...fence.fence, token: "wrong-token" } as never }, next, planned)).toBe(false)
    expect(await store.get(workflowChildId(id, "a"))).toBeNull()
    expect(await store.get(id)).toMatchObject({ status: "pending" })
    // The genuine fence still commits, and replaying it afterwards starts nothing twice.
    expect(await store.commitWithChildren(fence, next, planned)).toBe(true)
    expect(await store.commitWithChildren(fence, next, planned)).toBe(false)
    expect(await store.listChildren(id, 10)).toHaveLength(1)
  })

  it("fails closed on a forged plan: nothing is written and the parent is unchanged", async () => {
    const { store } = getHarness()
    const id = `${prefix}-forged`
    const { claim: claimed, fence } = await running(store, id, "children-forged")
    const [issued] = plans(claimed.instance, ["a"])
    const forgeries: unknown[] = [
      { ...issued }, JSON.parse(JSON.stringify(issued)), Object.assign(Object.create(Object.getPrototypeOf(issued) as object), issued),
      { ...issued, authority: authorityFor({ kind: "tenant", tenantId: "t2" }, { definitionVersion: 1 }) }, "forged",
    ]
    for (const forged of forgeries) {
      await expect(store.commitWithChildren(fence, waitForChild(claimed.instance, "a"), [forged as WorkflowChildStartPlan])).rejects.toMatchObject({ childCode: "CHILD_PLAN_INVALID" })
    }
    expect(await store.get(workflowChildId(id, "a"))).toBeNull()
    expect(await store.get(id)).toMatchObject({ status: "pending", revision: claimed.instance.revision })
    // The fence is still good after the refusals.
    expect(await store.commitWithChildren(fence, waitForChild(claimed.instance, "a"), [issued!])).toBe(true)
  })

  it("refuses a plan issued for another parent (forged parent id)", async () => {
    const { store } = getHarness()
    const mine = `${prefix}-mine`
    const other = `${prefix}-other`
    await startWithAuthority(store, other)
    await startWithAuthority(store, mine)
    const claimedBoth = await claimAll(store, [mine, other], "children-mismatch")
    const { claim: claimed, fence } = claimedBoth[mine]!
    const foreign = plans(claimedBoth[other]!.claim.instance, ["a"])
    await expect(store.commitWithChildren(fence, waitForChild(claimed.instance, "a"), foreign)).rejects.toMatchObject({ childCode: "CHILD_PARENT_MISMATCH" })
    expect(await store.get(workflowChildId(other, "a"))).toBeNull()
    expect(await store.get(workflowChildId(mine, "a"))).toBeNull()
  })

  it("enforces the per-parent limit across commits, under the parent's lock, atomically", async () => {
    const { store } = getHarness()
    const id = `${prefix}-limits`
    const two = { ...limits, maxChildrenPerParent: 2 }
    const { claim: first, fence } = await running(store, id, "children-limits")
    await expect(store.commitWithChildren(fence, applyWorkflowStep(first.instance, { kind: "next", step: "run" }, new Date()), plans(first.instance, ["a", "b", "c"], { limits: two }))).rejects.toMatchObject({ childCode: "CHILD_LIMIT_EXCEEDED" })
    expect(await store.listChildren(id, 10)).toEqual([])
    expect(await store.get(id)).toMatchObject({ status: "pending", revision: first.instance.revision })
    expect(await store.commitWithChildren(fence, applyWorkflowStep(first.instance, { kind: "next", step: "run" }, new Date()), plans(first.instance, ["a"], { limits: two }))).toBe(true)
    // existing (1) + planned (2) > 2, though neither commit alone exceeds the limit.
    const second = await claim(store, id, "children-limits-2")
    await expect(store.commitWithChildren(second.fence, applyWorkflowStep(second.claim.instance, { kind: "next", step: "run" }, new Date()), plans(second.claim.instance, ["b", "c"], { limits: two }))).rejects.toMatchObject({ childCode: "CHILD_LIMIT_EXCEEDED" })
    expect((await store.listChildren(id, 10)).map((row) => row.childKey)).toEqual(["a"])
    expect(await store.commitWithChildren(second.fence, applyWorkflowStep(second.claim.instance, { kind: "next", step: "run" }, new Date()), plans(second.claim.instance, ["b"], { limits: two }))).toBe(true)
    expect((await store.listChildren(id, 10)).map((row) => row.childKey)).toEqual(["a", "b"])
    // A key started by an earlier commit of the same parent is a duplicate.
    const third = await claim(store, id, "children-limits-3")
    await expect(store.commitWithChildren(third.fence, applyWorkflowStep(third.claim.instance, { kind: "next", step: "run" }, new Date()), plans(third.claim.instance, ["a"], { limits }))).rejects.toMatchObject({ childCode: "CHILD_KEY_DUPLICATE" })
  })

  it("refuses a child below the depth limit and a child key that already exists for the parent", async () => {
    const { store } = getHarness()
    const id = `${prefix}-depth`
    await spawn(store, id, ["a"], { limits: { ...limits, maxDepth: 1 } })
    const a = workflowChildId(id, "a")
    const { claim: claimed, fence } = await claim(store, a, "children-depth")
    expect(claimed.instance).toMatchObject({ depth: 1 })
    const grand = planWorkflowChildren({ parent: claimed.instance, parentAuthority: claimed.instance.authority!, children: [{ key: "g", workflowType: "kid", workflowVersion: 1, variables: {} }], limits: { ...limits, maxDepth: 1 }, definition, now: new Date() })
    await expect(store.commitWithChildren(fence, waitForChild(claimed.instance, "g"), grand)).rejects.toMatchObject({ childCode: "CHILD_DEPTH_EXCEEDED" })
    expect(await store.get(workflowChildId(a, "g"))).toBeNull()
    expect(await store.get(a)).toMatchObject({ status: "pending" })

    const dup = `${prefix}-dup`
    const { claim: dupClaim, fence: dupFence } = await running(store, dup, "children-dup")
    await expect(store.commitWithChildren(dupFence, waitForChild(dupClaim.instance, "a"), plans(dupClaim.instance, ["a", "a"]))).rejects.toMatchObject({ childCode: "CHILD_KEY_DUPLICATE" })
    expect(await store.listChildren(dup, 10)).toEqual([])
    expect(await store.get(dup)).toMatchObject({ status: "pending", revision: dupClaim.instance.revision })
  })

  it("cancelling a parent cancels its live descendants at every depth, durably and in one step", async () => {
    const { store, rows } = getHarness()
    const id = `${prefix}-cancel`
    await spawn(store, id, ["a", "b"])
    const a = workflowChildId(id, "a")
    const b = workflowChildId(id, "b")
    // a starts a grandchild; b finishes first, so it is not touched.
    const claimedKids = await claimAll(store, [a, b], "children-cancel-a")
    const { claim: aClaim, fence: aFence } = claimedKids[a]!
    const g = workflowChildId(a, "g")
    expect(await store.commitWithChildren(aFence, waitForChild(aClaim.instance, "g"), planWorkflowChildren({ parent: aClaim.instance, parentAuthority: aClaim.instance.authority!, children: [{ key: "g", workflowType: "kid", workflowVersion: 1, variables: {} }], limits, definition, now: new Date() }))).toBe(true)
    expect(await store.commit(claimedKids[b]!.fence, applyWorkflowStep(claimedKids[b]!.claim.instance, { kind: "complete" }, new Date()))).toBe(true)
    expect(await store.get(g)).toMatchObject({ depth: 2, parentId: a })
    expect(await store.cancel(id)).toBe(true)
    for (const cancelled of [id, a, g]) expect(await store.get(cancelled), cancelled).toMatchObject({ status: "cancelled" })
    expect(await store.get(b)).toMatchObject({ status: "succeeded" })
    expect(sorted(await rows([a, g]))).toEqual(sorted([
      { id: a, parentId: id, childKey: "a", depth: 1, settlePending: true },
      { id: g, parentId: a, childKey: "g", depth: 2, settlePending: true },
    ]))
    // Idempotent: nothing left to cancel.
    expect(await store.cancel(id)).toBe(false)
  })

  it("a parent that fails cancels its live children in the failing commit", async () => {
    const { store } = getHarness()
    const id = `${prefix}-fail`
    const bystander = `${prefix}-fail-other`
    await spawn(store, bystander, ["x"])
    const { claim: first, fence } = await running(store, id, "children-fail")
    expect(await store.commitWithChildren(fence, applyWorkflowStep(first.instance, { kind: "next", step: "run" }, new Date()), plans(first.instance, ["a", "b"]))).toBe(true)
    const second = await claim(store, id, "children-fail-2")
    expect(await store.commit(second.fence, applyWorkflowStep(second.claim.instance, { kind: "fail", error: "parent broke" }, new Date()))).toBe(true)
    expect(await statusOf(store, id)).toBe("failed")
    expect(await statusOf(store, workflowChildId(id, "a"))).toBe("cancelled")
    expect(await statusOf(store, workflowChildId(id, "b"))).toBe("cancelled")
    expect(await statusOf(store, workflowChildId(bystander, "x"))).toBe("pending")
  })

  it("a child that completes concurrently with the parent's cancellation is never left live", async () => {
    const { store, raceRuns } = getHarness()
    for (let run = 0; run < (raceRuns ?? 30); run++) {
      const id = `${prefix}-race-${run}`
      await spawn(store, id, ["a"])
      const a = workflowChildId(id, "a")
      const { claim: claimed, fence } = await claim(store, a, "children-race")
      const finishing = store.commit(fence, applyWorkflowStep(claimed.instance, { kind: "complete" }, new Date()))
      const [, committed] = await Promise.all([run % 2 === 0 ? store.cancel(id) : Promise.resolve(false), finishing])
      if (run % 2 === 1) await store.cancel(id)
      const parent = await store.get(id)
      const child = await store.get(a)
      expect(parent!.status, `parent ${run}`).toBe("cancelled")
      expect(["cancelled", "succeeded"], `child ${run}: ${child!.status} (committed ${committed})`).toContain(child!.status)
      // The result of a child that lost the race (cancelled, fence refused) is still delivered at most once and never wakes a cancelled parent.
      await settleWorkflowChildren(store, { limit: 1000 })
      expect((await store.get(id))!.status).toBe("cancelled")
    }
  })

  it("delivers a child's result to the parent exactly once, however often settlement runs", async () => {
    const { store, rows } = getHarness()
    const id = `${prefix}-settle`
    await spawn(store, id, ["a"])
    const a = workflowChildId(id, "a")
    expect(await store.listUnsettledChildren(1000)).toEqual(expect.not.arrayContaining([expect.objectContaining({ id: a })]))
    await finish(store, a)
    expect((await store.listUnsettledChildren(1000)).map((row) => row.id)).toContain(a)
    expect((await rows([a]))[0]!.settlePending).toBe(true)
    await settleWorkflowChildren(store, { limit: 1000 })
    await settleWorkflowChildren(store, { limit: 1000 })
    expect((await store.listUnsettledChildren(1000)).map((row) => row.id)).not.toContain(a)
    expect((await rows([a]))[0]!.settlePending).toBe(false)
    expect(await store.get(id)).toMatchObject({ status: "pending" })
    expect(await store.getSignalById!(id, a)).toMatchObject({ id: a, name: "workflow.child.a", payload: { childId: a, key: "a", outcome: "succeeded" } })
    // A crash between the delivery and the mark repeats both: re-marking and re-listing change nothing.
    await store.markChildSettled(a)
    expect(await store.deliverSignal({ id: `${id}-user`, instanceId: id, name: "other", payload: {} })).toMatchObject({ duplicate: false })
  })

  it("settles a child whose parent has ended without waking it", async () => {
    const { store } = getHarness()
    const id = `${prefix}-ended`
    await spawn(store, id, ["a"])
    const a = workflowChildId(id, "a")
    expect(await store.cancel(id)).toBe(true)
    await settleWorkflowChildren(store, { limit: 1000 })
    expect((await store.listUnsettledChildren(1000)).map((row) => row.id)).not.toContain(a)
    expect(await store.get(id)).toMatchObject({ status: "cancelled" })
  })

  it("keeps the namespace reserved: callers cannot start a wfchild id or deliver a child result signal", async () => {
    const { store } = getHarness()
    const id = `${prefix}-reserved`
    await startWithAuthority(store, id)
    await expect(startWithAuthority(store, `wfchild:${id}:a`)).rejects.toThrow(/reserved/i)
    await expect(store.deliverSignal({ id: `${id}-s`, instanceId: id, name: "workflow.child.a", payload: {} })).rejects.toThrow(/reserved/i)
    await expect(store.deliverSignal({ id: `wfchild:${id}:a`, instanceId: id, name: "go", payload: {} })).rejects.toThrow(/reserved/i)
    expect(await store.get(`wfchild:${id}:a`)).toBeNull()
  })

  it("does not prune the child result receipt a live parent step resumed from, nor any child row", async () => {
    const { store, ageConsumed, rows, prune } = getHarness()
    if (prune === undefined) return
    const id = `${prefix}-prune`
    await spawn(store, id, ["a"])
    const a = workflowChildId(id, "a")
    await finish(store, a)
    await settleWorkflowChildren(store, { limit: 1000 })
    const { claim: resumed } = await claim(store, id, "children-prune")
    expect(resumed.instance.resumeSignalId).toBe(a)
    await ageConsumed(id, a, 3 * DAY)
    await prune(MIN_WORKFLOW_SIGNAL_RETENTION_MS)
    expect(await store.getSignalById!(id, a)).toMatchObject({ id: a })
    expect(await store.get(a)).toMatchObject({ status: "succeeded" })
    expect((await rows([a]))[0]).toMatchObject({ parentId: id })
  })

  it("refuses to complete a parent while a child has not ended: nothing changes, the fence stays good, and it completes once the child has ended", async () => {
    const { store } = getHarness()
    const second = `${prefix}-live2`
    const { claim: claimed, fence } = await running(store, second, "children-live")
    expect(await store.commitWithChildren(fence, applyWorkflowStep(claimed.instance, { kind: "next", step: "run" }, new Date()), plans(claimed.instance, ["a"]))).toBe(true)
    const both = await claimAll(store, [second, workflowChildId(second, "a")], "children-live-2")
    const again = { claim: both[second]!.claim, fence: both[second]!.fence }
    const done = applyWorkflowStep(again.claim.instance, { kind: "complete" }, new Date())
    await expect(store.commit(again.fence, done)).rejects.toMatchObject({ childCode: "CHILD_LIVE_AT_COMPLETION" })
    await expect(store.commitWithChildren(again.fence, done, [])).rejects.toMatchObject({ childCode: "CHILD_LIVE_AT_COMPLETION" })
    expect(await store.get(second)).toMatchObject({ status: "pending", revision: again.claim.instance.revision })
    expect(await statusOf(store, workflowChildId(second, "a"))).toBe("pending")
    // A stale fence is still just false, not the refusal.
    expect(await store.commit({ ...again.fence, revision: again.fence.revision + 1 }, done)).toBe(false)
    // The claim is intact: end the child, then the same fence completes the parent.
    const kid = both[workflowChildId(second, "a")]!
    expect(await store.commit(kid.fence, applyWorkflowStep(kid.claim.instance, { kind: "fail", error: "x" }, new Date()))).toBe(true)
    expect(await store.commit(again.fence, done)).toBe(true)
    expect(await store.get(second)).toMatchObject({ status: "succeeded" })
  })

  it("a parent entering compensation cancels its live descendants in the same commit", async () => {
    const { store } = getHarness()
    const id = `${prefix}-comp`
    const { claim: first, fence } = await running(store, id, "children-comp")
    expect(await store.commitWithChildren(fence, applyWorkflowStep(first.instance, { kind: "next", step: "run" }, new Date()), plans(first.instance, ["a"]))).toBe(true)
    const a = workflowChildId(id, "a")
    const both = await claimAll(store, [id, a], "children-comp-2")
    const kid = both[a]!
    expect(await store.commitWithChildren(kid.fence, waitForChild(kid.claim.instance, "g"), planWorkflowChildren({ parent: kid.claim.instance, parentAuthority: kid.claim.instance.authority!, children: [{ key: "g", workflowType: "kid", workflowVersion: 1, variables: {} }], limits, definition, now: new Date() }))).toBe(true)
    const second = both[id]!
    const failing = failWorkflowStep({ ...second.claim.instance, compensationStack: ["undo"] }, createWorkflowFailure({ code: "STEP_FAILED", message: "x", step: "run", phase: "execute", attempt: 1, at: new Date() }), new Date())
    expect(failing.status).toBe("compensating")
    expect(await store.commit(second.fence, failing)).toBe(true)
    expect(await statusOf(store, id)).toBe("compensating")
    expect(await statusOf(store, a)).toBe("cancelled")
    expect(await statusOf(store, workflowChildId(a, "g"))).toBe("cancelled")
  })

  it("bounds the whole tree under the root's lock: the descendant that would exceed it is refused with nothing written", async () => {
    const { store } = getHarness()
    const id = `${prefix}-tree`
    const three = { ...limits, maxTreeSize: 3 }
    await spawn(store, id, ["a", "b"], { limits: three })
    const a = workflowChildId(id, "a")
    const kids = await claimAll(store, [a, workflowChildId(id, "b")], "children-tree")
    const grandchild = (parent: WorkflowInstance, key: string) => planWorkflowChildren({ parent, parentAuthority: parent.authority!, children: [{ key, workflowType: "kid", workflowVersion: 1, variables: {} }, { key: `${key}2`, workflowType: "kid", workflowVersion: 1, variables: {} }], limits: three, definition, now: new Date() })
    const first = kids[a]!
    // 2 descendants so far; two more would make 4 > 3.
    await expect(store.commitWithChildren(first.fence, waitForChild(first.claim.instance, "g"), grandchild(first.claim.instance, "g"))).rejects.toMatchObject({ childCode: "CHILD_TREE_LIMIT_EXCEEDED" })
    expect(await store.listChildren(a, 10)).toEqual([])
    expect(await store.get(a)).toMatchObject({ status: "pending", revision: first.claim.instance.revision })
    // One more fits exactly (3), and the next one does not.
    expect(await store.commitWithChildren(first.fence, applyWorkflowStep(first.claim.instance, { kind: "next", step: "run" }, new Date()), plans(first.claim.instance, ["h"], { limits: three }))).toBe(true)
    const again = await claim(store, a, "children-tree-2")
    await expect(store.commitWithChildren(again.fence, applyWorkflowStep(again.claim.instance, { kind: "next", step: "run" }, new Date()), plans(again.claim.instance, ["i"], { limits: three }))).rejects.toMatchObject({ childCode: "CHILD_TREE_LIMIT_EXCEEDED" })
    expect(await store.get(workflowChildId(a, "i"))).toBeNull()
  })

  it("two subtrees growing at once cannot both fit under the root's limit", async () => {
    const { store, raceRuns } = getHarness()
    const cap = { ...limits, maxTreeSize: 4 }
    for (let run = 0; run < Math.min(raceRuns ?? 30, 15); run++) {
      const id = `${prefix}-treerace-${run}`
      await spawn(store, id, ["a", "b"], { limits: cap })
      const kids = await claimAll(store, [workflowChildId(id, "a"), workflowChildId(id, "b")], "children-treerace")
      const grow = (entry: (typeof kids)[string], tag: string) => store.commitWithChildren(entry.fence, applyWorkflowStep(entry.claim.instance, { kind: "next", step: "run" }, new Date()), plans(entry.claim.instance, [`${tag}1`, `${tag}2`], { limits: cap })).then((value) => ({ ok: value }), (error: unknown) => ({ error }))
      const results = await Promise.all(Object.values(kids).map((entry, index) => grow(entry, `t${index}`)))
      const refused = results.filter((result) => "error" in result && (result.error as { childCode?: string }).childCode === "CHILD_TREE_LIMIT_EXCEEDED")
      const accepted = results.filter((result) => "ok" in result && result.ok === true)
      expect({ accepted: accepted.length, refused: refused.length }, `run ${run}: ${JSON.stringify(results)}`).toEqual({ accepted: 1, refused: 1 })
    }
  })

  it("runs a parent and its children end to end through the dispatcher: the parent resumes with the child's result", async () => {
    const { store } = getHarness()
    const id = `${prefix}-e2e`
    const registry = createWorkflowRegistry()
    registry.register(childDefinition)
    registry.register(defineWorkflow({
      type: "boss", version: 1, initialStep: "run", decodeVariables: decode,
      steps: {
        run: {
          name: "run", datasource: "d", execute: async (context) => (context.childResult
            ? { kind: "complete" as const, variables: { outcome: context.childResult.outcome, childVariables: context.childResult.variables } }
            : { kind: "wait" as const, signal: workflowChildSignalName("a"), children: [{ key: "a", workflowType: "kid", workflowVersion: 1, variables: { from: "boss" } }] }),
        },
      },
    }))
    await store.start({ id, workflowType: "boss", workflowVersion: 1, executionScope: scope, initialStep: "run", variables: {}, authority: authorityFor(scope, { definitionVersion: 1 }) })
    for (let tick = 0; tick < 8 && (await statusOf(store, id)) !== "succeeded"; tick++) {
      await dispatchWorkflows({ store, registry, workerId: "children-e2e", claimLimit: 50, leaseDurationMs: 30_000, childWorkflows: {} })
    }
    expect(await store.get(id)).toMatchObject({ status: "succeeded", variables: { outcome: "succeeded", childVariables: { from: "boss" } } })
    expect(await store.get(workflowChildId(id, "a"))).toMatchObject({ status: "succeeded", parentId: id })
  })
}
