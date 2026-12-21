import { describe, expect, it } from "vitest"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import {
  MAX_WORKFLOW_CHILDREN_PER_PARENT, MAX_WORKFLOW_CHILDREN_PER_STEP, MAX_WORKFLOW_CHILD_TREE_SIZE, assertNoLiveChildrenAtCompletion, MAX_WORKFLOW_CHILD_DEPTH, WorkflowChildError, assertIssuedWorkflowChildPlan, assertStartableWorkflowId,
  assertWellFormedChildStarts, assertWorkflowChildPlanAdmissible, assertWorkflowSignalDeliverable, buildWorkflowChildResult, canListWorkflowChildren, childOutcome,
  isIssuedWorkflowChildPlan, isWorkflowChildSignalName, planWorkflowChildren, resolveWorkflowChildLimits, resolveWorkflowChildSettle, settleWorkflowChildren, supportsWorkflowChildren, workflowChildId,
  workflowChildKeyOfSignalName, workflowChildSignalName,
} from "../childWorkflows"
import { defineWorkflow } from "../workflowDefinition"
import type { WorkflowChildStart, WorkflowDefinition, WorkflowInstance } from "../types"

const SCOPE = { kind: "tenant", tenantId: "t1" } as never
const OTHER = { kind: "tenant", tenantId: "t2" } as never
const kid: WorkflowDefinition = defineWorkflow({ type: "kid", version: 1, initialStep: "run", decodeVariables: (value) => { if ((value as { bad?: unknown }).bad) throw new Error("nope"); return value as Record<string, unknown> }, steps: { run: { name: "run", datasource: "d", execute: async () => ({ kind: "complete" as const }) } } })
const lookup = (type: string, version: number) => (type === "kid" && version === 1 ? kid : undefined)
const start = (over: Record<string, unknown> = {}): WorkflowChildStart => ({ key: "c1", workflowType: "kid", workflowVersion: 1, variables: {}, ...over }) as WorkflowChildStart
const plan = (children: WorkflowChildStart[], parentId = "p1", limits: { maxDepth: number; maxChildrenPerParent: number; maxTreeSize: number } = { maxDepth: 3, maxChildrenPerParent: 5, maxTreeSize: 50 }) => planWorkflowChildren({ parent: { id: parentId, executionScope: SCOPE }, parentAuthority: testAuthority(SCOPE), children, limits, definition: lookup, now: new Date() })

describe("child workflows: limits", () => {
  it("defaults, accepts the bounds and refuses everything else with the documented messages", () => {
    expect(resolveWorkflowChildLimits({})).toEqual({ maxDepth: 4, maxChildrenPerParent: 32, maxTreeSize: 256 })
    expect(Object.isFrozen(resolveWorkflowChildLimits({}))).toBe(true)
    expect(resolveWorkflowChildLimits({ maxDepth: 1, maxChildrenPerParent: 1, maxTreeSize: 1 })).toEqual({ maxDepth: 1, maxChildrenPerParent: 1, maxTreeSize: 1 })
    expect(resolveWorkflowChildLimits({ maxDepth: MAX_WORKFLOW_CHILD_DEPTH, maxChildrenPerParent: MAX_WORKFLOW_CHILDREN_PER_PARENT, maxTreeSize: MAX_WORKFLOW_CHILD_TREE_SIZE })).toEqual({ maxDepth: 16, maxChildrenPerParent: 1000, maxTreeSize: 10000 })
    for (const options of [undefined, null, 3, "x"]) expect(() => resolveWorkflowChildLimits(options as never)).toThrow("Workflow childWorkflows must be an object")
    for (const maxDepth of [0, 17, 1.5, Number.NaN, "2"]) expect(() => resolveWorkflowChildLimits({ maxDepth: maxDepth as never })).toThrow("Workflow childWorkflows.maxDepth must be an integer from 1 to 16")
    for (const maxTreeSize of [0, 10001, 2.5, Number.NaN]) expect(() => resolveWorkflowChildLimits({ maxTreeSize })).toThrow("Workflow childWorkflows.maxTreeSize must be an integer from 1 to 10000")
    for (const maxChildrenPerParent of [0, 1001, 2.5, Number.POSITIVE_INFINITY]) expect(() => resolveWorkflowChildLimits({ maxChildrenPerParent })).toThrow("Workflow childWorkflows.maxChildrenPerParent must be an integer from 1 to 1000")
  })
})

describe("child workflows: names and ids", () => {
  it("builds and reads the reserved names exactly", () => {
    expect(workflowChildId("p", "k")).toBe("wfchild:p:k")
    expect(workflowChildSignalName("k")).toBe("workflow.child.k")
    expect(isWorkflowChildSignalName("workflow.child.k")).toBe(true)
    expect(isWorkflowChildSignalName("workflow.child")).toBe(false)
    expect(isWorkflowChildSignalName("xworkflow.child.k")).toBe(false)
    expect(workflowChildKeyOfSignalName("workflow.child.k-1")).toBe("k-1")
    expect(workflowChildKeyOfSignalName("workflow.child.")).toBeNull()
    expect(workflowChildKeyOfSignalName("workflow.child.-bad")).toBeNull()
    expect(workflowChildKeyOfSignalName("approve")).toBeNull()
    expect(workflowChildKeyOfSignalName(`workflow.child.${"a".repeat(64)}`)).toBe("a".repeat(64))
    expect(workflowChildKeyOfSignalName(`workflow.child.${"a".repeat(65)}`)).toBeNull()
  })

  it("refuses start ids in the child namespace with a message, and nothing else", () => {
    expect(() => assertStartableWorkflowId("wfchild:p:k")).toThrow('Workflow id refused: ids beginning with "wfchild:" are reserved for child workflows. Fix: choose an id that does not start with "wfchild:".')
    expect(() => assertStartableWorkflowId("wfchild")).not.toThrow()
    expect(() => assertStartableWorkflowId("order-1")).not.toThrow()
  })

  it("refuses a delivery by name or by id unless core issued it", () => {
    const reserved = "Workflow signal names and ids in the child workflow namespace are reserved for core"
    expect(() => assertWorkflowSignalDeliverable({ id: "s", name: "workflow.child.k" })).toThrow(reserved)
    expect(() => assertWorkflowSignalDeliverable({ id: "wfchild:p:k", name: "go" })).toThrow(reserved)
    expect(() => assertWorkflowSignalDeliverable({ id: "s", name: "go" })).not.toThrow()
    expect(() => assertWorkflowSignalDeliverable({ id: "wfchild", name: "workflow.child" })).not.toThrow()
    expect(() => assertWorkflowSignalDeliverable({ id: 1 as never, name: 2 as never })).not.toThrow()
  })
})

describe("child workflows: the shape of children", () => {
  const bad = (children: unknown, kind = "next") => () => assertWellFormedChildStarts(children, kind)
  const prefix = "Workflow step returned malformed children: "
  it("accepts next, wait and sleep results with one to the maximum number of well-formed children", () => {
    for (const kind of ["next", "wait", "sleep"]) expect(bad([start()], kind)).not.toThrow()
    expect(bad(Array.from({ length: MAX_WORKFLOW_CHILDREN_PER_STEP }, (_, index) => start({ key: `k${index}` })))).not.toThrow()
    expect(bad([start({ key: "a".repeat(64) }), start({ key: "A.b_c-9", workflowVersion: 7 })])).not.toThrow()
  })
  it("refuses every malformation with its reason", () => {
    expect(bad([start()], "complete")).toThrow(`${prefix}a complete result cannot start children`)
    expect(bad("x")).toThrow(`${prefix}children must be an array`)
    expect(bad({})).toThrow(`${prefix}children must be an array`)
    expect(bad([])).toThrow(`${prefix}a step starts 1 to 32 children`)
    expect(bad(Array.from({ length: 33 }, (_, index) => start({ key: `k${index}` })))).toThrow(`${prefix}a step starts 1 to 32 children`)
    for (const child of [null, undefined, 3, "c", [start()]]) expect(bad([child])).toThrow(`${prefix}each child must be an object`)
    for (const name of ["authority", "scope", "parentId", "id", "depth"]) expect(bad([start({ [name]: 1 })])).toThrow(`${prefix}a child names "${name}"; only key, workflowType, workflowVersion, variables are allowed (scope, authority and parent are decided by core)`)
    for (const key of [undefined, 3, "", "-a", ".a", "a b", "a".repeat(65), "a/b"]) expect(bad([start({ key })])).toThrow(`${prefix}child key must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
    expect(bad([start(), start()])).toThrow(`${prefix}child key "c1" appears twice`)
    for (const workflowType of [undefined, "", 3]) expect(bad([start({ workflowType })])).toThrow(`${prefix}child workflowType must be a non-empty string`)
    for (const workflowVersion of [undefined, 0, -1, 1.5, "1"]) expect(bad([start({ workflowVersion })])).toThrow(`${prefix}child workflowVersion must be a positive integer`)
    for (const variables of [undefined, null, 0, "v", [1]]) expect(bad([start({ variables })])).toThrow(`${prefix}child variables must be an object`)
  })
})

describe("child workflows: plans", () => {
  it("issues frozen plans with everything derived, and recognizes only those", () => {
    const [issued] = plan([start({ variables: { a: 1 } })])
    expect(issued).toMatchObject({ parentId: "p1", key: "c1", childId: "wfchild:p1:c1", workflowType: "kid", workflowVersion: 1, initialStep: "run", variables: { a: 1 }, limits: { maxDepth: 3, maxChildrenPerParent: 5, maxTreeSize: 50 } })
    expect(issued!.executionScope).toEqual(SCOPE)
    expect(Object.isFrozen(issued)).toBe(true)
    expect(Object.isFrozen(issued!.variables)).toBe(true)
    expect(Object.isFrozen(issued!.executionScope)).toBe(true)
    expect(Object.isFrozen(plan([start()]))).toBe(true)
    expect(isIssuedWorkflowChildPlan(issued)).toBe(true)
    for (const forged of [{ ...issued }, null, undefined, "plan", 3, {}]) expect(isIssuedWorkflowChildPlan(forged)).toBe(false)
    expect(() => assertIssuedWorkflowChildPlan(issued)).not.toThrow()
    expect(() => assertIssuedWorkflowChildPlan({ ...issued })).toThrow("A child workflow plan must be issued by core (planWorkflowChildren)")
    try { assertIssuedWorkflowChildPlan(null) } catch (error) { expect(error).toMatchObject({ childCode: "CHILD_PLAN_INVALID" }) }
  })
  it("copies the parent's scope and variables so later changes to the inputs cannot reach the plan", () => {
    const scope = { kind: "tenant", tenantId: "t1" } as { kind: string; tenantId: string }
    const variables = { a: { b: 1 } }
    const [issued] = planWorkflowChildren({ parent: { id: "p1", executionScope: scope as never }, parentAuthority: testAuthority(SCOPE), children: [start({ variables })], limits: { maxDepth: 3, maxChildrenPerParent: 5, maxTreeSize: 50 }, definition: lookup, now: new Date() })
    scope.tenantId = "t9"; variables.a.b = 2
    expect(issued!.executionScope).toEqual(SCOPE)
    expect(issued!.variables).toEqual({ a: { b: 1 } })
  })
  it("refuses an unregistered definition, an over-long id, and variables the definition rejects, each with its message", () => {
    expect(() => plan([start({ workflowType: "other" })])).toThrow("Child workflow is not registered: other@1")
    expect(() => plan([start({ workflowVersion: 2 })])).toThrow("Child workflow is not registered: kid@2")
    // wfchild:<parent>:<key> is 100 bytes at the limit and 101 over it.
    const parent = "p".repeat(100 - "wfchild:".length - ":c1".length)
    expect(() => plan([start()], parent)).not.toThrow()
    expect(() => plan([start()], `${parent}x`)).toThrow("Child workflow id exceeds 100 bytes; use a shorter key or parent id")
    expect(() => plan([start()], `${"é".repeat(40)}${"p".repeat(10)}`)).toThrow("exceeds 100 bytes")
    expect(() => plan([start({ variables: { bad: true } })])).toThrow("Child workflow variables are invalid: nope")
    expect(() => plan([start({ variables: { when: () => 1 } })])).toThrow(/^Child workflow variables are invalid: /)
    expect(() => plan([start({ variables: { n: Number.NaN } })])).toThrow("Child workflow variables are invalid")
  })
  it("derives each child's authority from the parent's with a workflow causation", () => {
    const [issued] = plan([start()])
    expect(issued!.authority.causation).toEqual({ kind: "workflow", workflowId: "p1" })
    expect(issued!.authority.definitionVersion).toBe(1)
  })
})

describe("child workflows: admission", () => {
  const state = (over: Partial<{ parentId: string; parentDepth: number; existingChildren: number; planned: number; treeDescendants: number }> = {}) => ({ parentId: "p1", parentDepth: 0, existingChildren: 0, planned: 1, treeDescendants: 0, ...over })
  const code = (fn: () => void): unknown => { try { fn() } catch (error) { return error instanceof WorkflowChildError ? error.childCode : error } return "ok" }
  it("checks the parent, the depth and the fan-out at their exact boundaries", () => {
    const [issued] = plan([start()], "p1", { maxDepth: 2, maxChildrenPerParent: 3, maxTreeSize: 50 })
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state()))).toBe("ok")
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ parentDepth: 1 })))).toBe("ok")
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ parentDepth: 2 })))).toBe("CHILD_DEPTH_EXCEEDED")
    expect(() => assertWorkflowChildPlanAdmissible(issued, state({ parentDepth: 2 }))).toThrow('Child workflow refused: depth 3 exceeds the limit of 2. Fix: flatten the workflow tree, or raise the child limit maxDepth.')
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ existingChildren: 2, planned: 1 })))).toBe("ok")
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ existingChildren: 2, planned: 2 })))).toBe("CHILD_LIMIT_EXCEEDED")
    expect(() => assertWorkflowChildPlanAdmissible(issued, state({ existingChildren: 2, planned: 2 }))).toThrow('Workflow p1 would have 4 children, but the limit is 3. Fix: start fewer children from one parent, or raise maxChildrenPerParent.')
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ parentId: "p2" })))).toBe("CHILD_PARENT_MISMATCH")
    expect(() => assertWorkflowChildPlanAdmissible(issued, state({ parentId: "p2" }))).toThrow("A child workflow plan names a different parent than the instance being committed")
    expect(code(() => assertWorkflowChildPlanAdmissible({ ...issued }, state()))).toBe("CHILD_PLAN_INVALID")
  })
  it("bounds the whole tree: descendants already in the tree plus the planned ones, at the exact boundary", () => {
    const [issued] = plan([start()], "p1", { maxDepth: 3, maxChildrenPerParent: 9, maxTreeSize: 4 })
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ treeDescendants: 3 })))).toBe("ok")
    expect(code(() => assertWorkflowChildPlanAdmissible(issued, state({ treeDescendants: 4 })))).toBe("CHILD_TREE_LIMIT_EXCEEDED")
    expect(() => assertWorkflowChildPlanAdmissible(issued, state({ treeDescendants: 3, planned: 2 }))).toThrow('Workflow p1 would grow its tree to 5 descendants, but the limit is 4. Fix: start fewer descendants, or raise maxTreeSize.')
  })
  it("refuses completion while children have not ended, and only then", () => {
    expect(() => assertNoLiveChildrenAtCompletion("p1", 0)).not.toThrow()
    expect(() => assertNoLiveChildrenAtCompletion("p1", 2)).toThrow("Workflow p1 cannot complete while 2 of its children have not ended")
    try { assertNoLiveChildrenAtCompletion("p1", 1) } catch (error) { expect(error).toMatchObject({ childCode: "CHILD_LIVE_AT_COMPLETION" }) }
  })
  it("a WorkflowChildError is a conflict carrying its code", () => {
    const error = new WorkflowChildError("m", "CHILD_KEY_DUPLICATE", { a: 1 })
    expect(error).toMatchObject({ message: "m", childCode: "CHILD_KEY_DUPLICATE", code: "CONFLICT" })
  })
})

describe("child workflows: store capability", () => {
  const full = { supportsChildWorkflows: true, commitWithChildren() {}, listUnsettledChildren() {}, markChildSettled() {}, listChildren() {}, getSignalById() {} }
  it("needs the marker and every method for a dispatcher, the marker and listChildren for an operator", () => {
    expect(supportsWorkflowChildren(full as never)).toBe(true)
    for (const name of Object.keys(full)) expect(supportsWorkflowChildren({ ...full, [name]: name === "supportsChildWorkflows" ? false : undefined } as never), name).toBe(false)
    expect(supportsWorkflowChildren({ ...full, supportsChildWorkflows: "yes" } as never)).toBe(false)
    expect(canListWorkflowChildren({ supportsChildWorkflows: true, listChildren() {} })).toBe(true)
    expect(canListWorkflowChildren({ supportsChildWorkflows: true })).toBe(false)
    expect(canListWorkflowChildren({ listChildren() {} })).toBe(false)
    expect(canListWorkflowChildren({ supportsChildWorkflows: 1, listChildren() {} })).toBe(false)
    expect(canListWorkflowChildren({})).toBe(false)
  })
})

function instance(over: Partial<WorkflowInstance> & { id: string }): WorkflowInstance {
  return { workflowType: "kid", workflowVersion: 1, executionScope: SCOPE, status: "succeeded", currentStep: "run", variables: { v: 1 }, stepAttempt: 0, compensationStack: [], waitingSignal: null, resumeSignalId: null, wakeAt: null, outcome: "succeeded", revision: 3, failure: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over } as WorkflowInstance
}

describe("child workflows: outcomes and results", () => {
  it("maps ended statuses with a known outcome, and nothing else", () => {
    for (const status of ["succeeded", "failed", "cancelled", "compensation_failed"] as const) expect(childOutcome({ status, outcome: "failed" })).toBe("failed")
    for (const outcome of ["succeeded", "failed", "cancelled"] as const) expect(childOutcome({ status: "succeeded", outcome })).toBe(outcome)
    for (const status of ["pending", "running", "waiting", "compensating"] as const) expect(childOutcome({ status, outcome: "succeeded" } as never)).toBeNull()
    expect(childOutcome({ status: "succeeded", outcome: null })).toBeNull()
    expect(childOutcome({ status: "succeeded", outcome: "weird" as never })).toBeNull()
  })

  const parent = { id: "p1", executionScope: SCOPE }
  const child = (over: Partial<WorkflowInstance> = {}) => instance({ id: "wfchild:p1:k", parentId: "p1", childKey: "k", ...over })
  const signal = { id: "wfchild:p1:k", name: "workflow.child.k" }
  it("builds the result from the child's own row, frozen", () => {
    const failure = { code: "X", message: "m", step: "run", phase: "execute", attempt: 1, at: new Date(1) } as never
    const result = buildWorkflowChildResult(parent, signal, child({ status: "failed", outcome: "failed", failure }))
    expect(result).toEqual({ key: "k", childId: "wfchild:p1:k", outcome: "failed", variables: { v: 1 }, failure })
    expect(Object.isFrozen(result)).toBe(true)
    expect(buildWorkflowChildResult(parent, signal, child())).toEqual({ key: "k", childId: "wfchild:p1:k", outcome: "succeeded", variables: { v: 1 }, failure: null })
  })
  it("refuses a mismatch of receipt, child, parent, key, scope or state", () => {
    expect(buildWorkflowChildResult(parent, { id: "x", name: "workflow.child.k" }, child())).toBeNull()
    expect(buildWorkflowChildResult(parent, { id: "wfchild:p1:k", name: "approve" }, child())).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, null)).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, child({ id: "wfchild:p1:z" }))).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, child({ parentId: "p2" }))).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, child({ childKey: "z" }))).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, child({ executionScope: OTHER }))).toBeNull()
    expect(buildWorkflowChildResult(parent, signal, child({ status: "running", outcome: null }))).toBeNull()
    expect(buildWorkflowChildResult({ id: "p2", executionScope: SCOPE }, signal, child())).toBeNull()
  })
})

describe("child workflows: settlement", () => {
  function store(rows: WorkflowInstance[]) {
    const delivered: unknown[] = []
    const marked: string[] = []
    return { delivered, marked, store: { listUnsettledChildren: async () => rows, deliverSignal: async (delivery: unknown) => { delivered.push(delivery); return { delivered: true, duplicate: false } }, markChildSettled: async (id: string) => { marked.push(id) } } as never }
  }
  const ended = (key: string, over: Partial<WorkflowInstance> = {}) => instance({ id: `wfchild:p1:${key}`, parentId: "p1", childKey: key, ...over })
  it("delivers a frozen, core-issued result for each valid child, marks it, and counts skipped rows without touching them", async () => {
    const { store: s, delivered, marked } = store([ended("a"), ended("b", { status: "running", outcome: null }), ended("c", { parentId: null }), ended("d", { childKey: null }), ended("e", { id: "wfchild:p1:zzz" }), ended("f", { status: "cancelled", outcome: "cancelled" })])
    expect(await settleWorkflowChildren(s)).toEqual({ settled: 2, skipped: 4 })
    expect(marked).toEqual(["wfchild:p1:a", "wfchild:p1:f"])
    expect(delivered).toEqual([
      { id: "wfchild:p1:a", instanceId: "p1", name: "workflow.child.a", payload: { childId: "wfchild:p1:a", key: "a", outcome: "succeeded" } },
      { id: "wfchild:p1:f", instanceId: "p1", name: "workflow.child.f", payload: { childId: "wfchild:p1:f", key: "f", outcome: "cancelled" } },
    ])
    expect(Object.isFrozen(delivered[0])).toBe(true)
    expect(Object.isFrozen((delivered[0] as { payload: unknown }).payload)).toBe(true)
    expect(() => assertWorkflowSignalDeliverable(delivered[0] as never)).not.toThrow()
    expect(() => assertWorkflowSignalDeliverable({ ...(delivered[0] as object) } as never)).toThrow("reserved for core")
  })
  it("validates the limit at its bounds", async () => {
    const { store: s } = store([])
    for (const limit of [1, 1000, 50]) expect(await settleWorkflowChildren(s, { limit })).toEqual({ settled: 0, skipped: 0 })
    for (const limit of [0, 1001, 1.5, Number.NaN]) await expect(settleWorkflowChildren(s, { limit })).rejects.toThrow("Workflow child settle limit must be an integer from 1 to 1000")
  })
  describe("concurrency", () => {
    const child = (parent: string, key: string) => instance({ id: `wfchild:${parent}:${key}`, parentId: parent, childKey: key })
    function slowStore(rows: WorkflowInstance[], failOn?: string) {
      let inFlight = 0
      let peak = 0
      const log: string[] = []
      const store = {
        listUnsettledChildren: async () => rows,
        deliverSignal: async (delivery: { id: string }) => {
          inFlight++; peak = Math.max(peak, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 5))
          inFlight--
          if (delivery.id === failOn) throw new Error("delivery failed")
          log.push(`deliver:${delivery.id}`)
          return { delivered: true, duplicate: false }
        },
        markChildSettled: async (id: string) => { log.push(`mark:${id}`) },
      } as never
      return { store, log, peak: () => peak }
    }
    const rows = [child("p1", "a"), child("p1", "b"), child("p2", "a"), child("p2", "b"), child("p3", "a")]
    it("settles different parents side by side and one parent's children in order", async () => {
      const h = slowStore(rows)
      expect(await settleWorkflowChildren(h.store, { concurrency: 3 })).toEqual({ settled: 5, skipped: 0 })
      expect(h.peak()).toBe(3)
      for (const parent of ["p1", "p2"]) expect(h.log.filter((entry) => entry.includes(`:${parent}:`))).toEqual([`deliver:wfchild:${parent}:a`, `mark:wfchild:${parent}:a`, `deliver:wfchild:${parent}:b`, `mark:wfchild:${parent}:b`])
    })
    it("settles one at a time by default", async () => {
      const h = slowStore(rows)
      await settleWorkflowChildren(h.store)
      expect(h.peak()).toBe(1)
      expect(h.log).toEqual(rows.flatMap((row) => [`deliver:${row.id}`, `mark:${row.id}`]))
    })
    it("stops starting parents after a failure, rethrows it, and leaves the failed child unmarked", async () => {
      const h = slowStore([child("p1", "a"), child("p2", "a"), child("p3", "a")], "wfchild:p1:a")
      await expect(settleWorkflowChildren(h.store, { concurrency: 1 })).rejects.toThrow("delivery failed")
      expect(h.log).toEqual([])
    })
    it("validates the concurrency at its bounds", async () => {
      const h = slowStore([])
      for (const concurrency of [1, 64]) expect(await settleWorkflowChildren(h.store, { concurrency })).toEqual({ settled: 0, skipped: 0 })
      for (const concurrency of [0, 65, 1.5, Number.NaN]) await expect(settleWorkflowChildren(h.store, { concurrency })).rejects.toThrow("Workflow child settle concurrency must be an integer from 1 to 64")
    })
    it("resolves the dispatcher's settle options with defaults and fails closed", () => {
      expect(resolveWorkflowChildSettle({})).toEqual({ limit: 50, concurrency: 1 })
      expect(resolveWorkflowChildSettle({ settleLimit: 1000, settleConcurrency: 64 })).toEqual({ limit: 1000, concurrency: 64 })
      for (const bad of [{ settleLimit: 0 }, { settleLimit: 1001 }, { settleLimit: 1.5 }]) expect(() => resolveWorkflowChildSettle(bad)).toThrow(/settleLimit/)
      for (const bad of [{ settleConcurrency: 0 }, { settleConcurrency: 65 }, { settleConcurrency: 1.5 }]) expect(() => resolveWorkflowChildSettle(bad)).toThrow(/settleConcurrency/)
    })
  })
  it("asks the store for the limit it was given, defaulting to 50", async () => {
    const limits: number[] = []
    const s = { listUnsettledChildren: async (limit: number) => { limits.push(limit); return [] } } as never
    await settleWorkflowChildren(s); await settleWorkflowChildren(s, { limit: 7 })
    expect(limits).toEqual([50, 7])
  })
})
