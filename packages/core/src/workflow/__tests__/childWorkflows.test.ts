import { describe, expect, it } from "vitest"
import { drive, ManualClock, MemoryWorkflowStore } from "../../__tests__/differential/workflowFixtures"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import { workflowFence } from "../../execution/__tests__/fenceFixtures"
import { createDurableExecutionAuthority, isIssuedDurableExecutionAuthority } from "../../security/durableExecutionAuthority"
import {
  WorkflowChildError, assertStartableWorkflowId, assertWellFormedChildStarts, assertWorkflowSignalDeliverable, buildWorkflowChildResult, planWorkflowChildren, resolveWorkflowChildLimits,
  settleWorkflowChildren, workflowChildId, workflowChildSignalName, type WorkflowChildStartPlan,
} from "../childWorkflows"
import { defineWorkflow } from "../workflowDefinition"
import { dispatchWorkflows, type WorkflowDispatchOptions } from "../workflowDispatcher"
import { createWorkflowRegistry } from "../workflowRegistry"
import type { WorkflowChildStart, WorkflowDefinition, WorkflowInstance, WorkflowStepContext, WorkflowStepResult } from "../types"

const SCOPE = { kind: "tenant", tenantId: "t1" } as never
const OTHER_SCOPE = { kind: "tenant", tenantId: "t2" } as never
const record = (value: unknown): Record<string, unknown> => value as Record<string, unknown>

type Behavior = (context: WorkflowStepContext) => Promise<WorkflowStepResult> | WorkflowStepResult

interface Harness {
  readonly clock: ManualClock
  readonly store: MemoryWorkflowStore
  readonly calls: string[]
  tick(options?: Partial<WorkflowDispatchOptions>): Promise<unknown>
  start(id: string, type?: string, variables?: Record<string, unknown>): Promise<WorkflowInstance>
  row(id: string): WorkflowInstance
}

/** parent: `spawn` starts the children its variables ask for and waits for them one by one; child: `run` follows its `mode` variable. */
function harness(overrides: { parentSpawn?: Behavior; childRun?: Behavior; extra?: WorkflowDefinition[] } = {}): Harness {
  const clock = new ManualClock()
  const store = new MemoryWorkflowStore(clock)
  const calls: string[] = []
  const registry = createWorkflowRegistry()
  const decode = (value: unknown) => value as Record<string, unknown>
  const defaultSpawn: Behavior = (context) => {
    calls.push(`parent:${context.instanceId}:${context.attempt}`)
    if (context.childResult) return { kind: "complete", variables: { outcome: context.childResult.outcome, childVariables: context.childResult.variables, failureCode: context.childResult.failure?.code ?? null } }
    const keys = (context.variables.keys as string[] | undefined) ?? ["c1"]
    return { kind: "wait", signal: workflowChildSignalName(keys[0]!), children: keys.map((key) => ({ key, workflowType: "child", workflowVersion: 1, variables: { mode: context.variables.mode ?? "ok" } })) }
  }
  const defaultRun: Behavior = (context) => {
    calls.push(`child:${context.instanceId}:${context.attempt}`)
    const mode = context.variables.mode
    if (mode === "fail") return { kind: "fail", error: "child broke" }
    if (mode === "spawn") return { kind: "wait", signal: workflowChildSignalName("g1"), children: [{ key: "g1", workflowType: "child", workflowVersion: 1, variables: { mode: "spawn" } }] }
    return { kind: "complete", variables: { done: true } }
  }
  registry.register(defineWorkflow({ type: "parent", version: 1, initialStep: "spawn", decodeVariables: decode, steps: { spawn: { name: "spawn", datasource: "d", execute: async (context) => (overrides.parentSpawn ?? defaultSpawn)(context) } } }))
  registry.register(defineWorkflow({ type: "child", version: 1, initialStep: "run", decodeVariables: decode, steps: { run: { name: "run", datasource: "d", execute: async (context) => (overrides.childRun ?? defaultRun)(context) } } }))
  for (const definition of overrides.extra ?? []) registry.register(definition)
  return {
    clock, store, calls,
    tick: (options = {}) => drive(dispatchWorkflows({ store, registry, workerId: "w1", claimLimit: 10, leaseDurationMs: 1000, clock, childWorkflows: {}, ...options }), clock),
    start: (id, type = "parent", variables = {}) => store.start({ id, workflowType: type, workflowVersion: 1, executionScope: SCOPE, initialStep: type === "parent" ? "spawn" : "run", variables }),
    row: (id) => store.rows.get(id)!,
  }
}

describe("child workflows: starting", () => {
  it("starts the child in the parent's commit, in the parent's scope, with derived authority and a deterministic id", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    const parent = h.row("p1")
    expect(parent).toMatchObject({ status: "waiting", waitingSignal: "workflow.child.c1" })
    const child = h.row(workflowChildId("p1", "c1"))
    expect(child).toMatchObject({ status: "pending", parentId: "p1", childKey: "c1", depth: 1, workflowType: "child", currentStep: "run", executionScope: SCOPE })
    expect(child.authority!.causation).toEqual({ kind: "workflow", workflowId: "p1" })
    expect(child.authority!.scope).toEqual(SCOPE)
    expect(child.authority!.provenance).toEqual(parent.authority!.provenance)
    expect(child.authority!.definitionVersion).toBe(1)
    expect(isIssuedDurableExecutionAuthority(child.authority)).toBe(true)
    expect(h.store.unsettled.has(child.id)).toBe(true)
  })

  it("resumes the parent with the child's result, delivered by core, after the child succeeds", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    await h.tick()
    expect(h.row(workflowChildId("p1", "c1"))).toMatchObject({ status: "succeeded", outcome: "succeeded" })
    // Settled and the parent claimed in the next tick.
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "succeeded", variables: { outcome: "succeeded", childVariables: { mode: "ok", done: true }, failureCode: null } })
    expect(h.store.unsettled.size).toBe(0)
    expect(h.store.receipts.filter((receipt) => receipt.instanceId === "p1")).toHaveLength(1)
  })

  it("resumes the parent with a failed child's failure", async () => {
    const h = harness()
    await h.start("p1", "parent", { mode: "fail" })
    await h.tick()
    await h.tick()
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "succeeded", variables: { outcome: "failed", failureCode: "STEP_FAILED" } })
  })

  it("resumes the parent with a cancelled child (an operator cancelled the child)", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    expect(await h.store.cancel(workflowChildId("p1", "c1"))).toBe(true)
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "succeeded", variables: { outcome: "cancelled", failureCode: "CANCELLED" } })
  })

  it("starts several children of one step at once; the parent consumes their results one wait at a time", async () => {
    const h = harness()
    await h.start("p1", "parent", { keys: ["a", "b"] })
    await h.tick()
    expect([...h.store.rows.keys()].filter((id) => id.startsWith("wfchild:"))).toEqual(["wfchild:p1:a", "wfchild:p1:b"])
  })

  it("is opt-in: without childWorkflows a step that returns children fails closed and starts nothing", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick({ childWorkflows: undefined } as never)
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_WORKFLOWS_DISABLED" } })
    expect([...h.store.rows.keys()]).toEqual(["p1"])
  })

  it("fails closed when the store cannot start children", async () => {
    const h = harness()
    await h.start("p1")
    const bare = new Proxy(h.store, { get: (target, property) => { if (property === "supportsChildWorkflows") return false; const value: unknown = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value } })
    await h.tick({ store: bare })
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_WORKFLOWS_UNSUPPORTED" } })
    expect(h.store.rows.size).toBe(1)
  })

  it("an unregistered child definition fails the step, starting nothing", async () => {
    const h = harness({ parentSpawn: () => ({ kind: "next", step: "spawn", children: [{ key: "x", workflowType: "ghost", workflowVersion: 1, variables: {} }] }) })
    await h.start("p1")
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "INVALID_STEP_RESULT" } })
    expect(h.store.rows.size).toBe(1)
  })

  it("child variables go through the child definition's decoder", async () => {
    const strict = defineWorkflow({ type: "strict", version: 1, initialStep: "s", decodeVariables: (value) => { if (!record(value).ok) throw new Error("not ok"); return record(value) }, steps: { s: { name: "s", datasource: "d", execute: async () => ({ kind: "complete" as const }) } } })
    const h = harness({ extra: [strict], parentSpawn: () => ({ kind: "next", step: "spawn", children: [{ key: "x", workflowType: "strict", workflowVersion: 1, variables: {} }] }) })
    await h.start("p1")
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "INVALID_STEP_RESULT" } })
    expect(h.store.rows.size).toBe(1)
  })
})

describe("child workflows: result settling", () => {
  it("delivers each child result once however often it is settled (duplicate completion delivery)", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    await h.tick()
    const store = h.store
    expect(await settleWorkflowChildren(store)).toEqual({ settled: 1, skipped: 0 })
    expect(await settleWorkflowChildren(store)).toEqual({ settled: 0, skipped: 0 })
    // A crash between the delivery and the mark: the child is unsettled again, the delivery is a duplicate and wakes nothing.
    store.unsettled.add(workflowChildId("p1", "c1"))
    const revision = h.row("p1").revision
    expect(await settleWorkflowChildren(store)).toEqual({ settled: 1, skipped: 0 })
    expect(h.row("p1").revision).toBe(revision)
    expect(store.receipts.filter((receipt) => receipt.instanceId === "p1")).toHaveLength(1)
    await h.tick()
    expect(h.row("p1").status).toBe("succeeded")
    expect(h.calls.filter((call) => call.startsWith("parent:p1"))).toHaveLength(2)
  })

  it("a result for a parent that already ended stores nothing and still settles the child", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    await h.store.cancel("p1")
    await h.tick()
    expect(h.row(workflowChildId("p1", "c1")).status).toBe("cancelled")
    expect(h.store.receipts).toHaveLength(0)
    expect(h.store.unsettled.size).toBe(0)
  })

  it("a child completing after its parent was cancelled cannot commit (cancellation fenced it out) and never resumes the parent", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    const childId = workflowChildId("p1", "c1")
    const claims = await h.store.claimDue({ workerId: "w9", limit: 1, leaseDurationMs: 1000 })
    expect(claims[0]!.instance.id).toBe(childId)
    await h.store.cancel("p1")
    const fence = { instanceId: childId, revision: claims[0]!.instance.revision, fence: claims[0]!.fence }
    expect(await h.store.commit(fence, { ...claims[0]!.instance, status: "succeeded", outcome: "succeeded" })).toBe(false)
    expect(h.row(childId).status).toBe("cancelled")
    expect(h.row("p1").status).toBe("cancelled")
  })

  it("settles nothing for a child that has not ended", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    expect(await settleWorkflowChildren(h.store)).toEqual({ settled: 0, skipped: 0 })
  })

  it("validates the settle limit", async () => {
    const h = harness()
    await expect(settleWorkflowChildren(h.store, { limit: 0 })).rejects.toThrow("limit")
    await expect(settleWorkflowChildren(h.store, { limit: 1001 })).rejects.toThrow("limit")
  })
})

describe("child workflows: cancellation", () => {
  it("cancelling a parent cancels its running children, transitively, durably", async () => {
    const h = harness()
    await h.start("p1", "parent", { mode: "spawn" })
    await h.tick()
    await h.tick()
    const child = workflowChildId("p1", "c1")
    const grandchild = workflowChildId(child, "g1")
    expect(h.row(grandchild)).toMatchObject({ parentId: child, depth: 2 })
    expect(await h.store.cancel("p1")).toBe(true)
    expect([h.row("p1").status, h.row(child).status, h.row(grandchild).status]).toEqual(["cancelled", "cancelled", "cancelled"])
    // Durable: nothing is left for a dispatcher to claim.
    expect(await h.store.claimDue({ workerId: "w", limit: 10, leaseDurationMs: 1000 })).toEqual([])
  })

  it("a child that must compensate stays compensating, and is not claimed as new work", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    const childId = workflowChildId("p1", "c1")
    h.store.rows.set(childId, { ...h.row(childId), compensationStack: ["undo"] })
    await h.store.cancel("p1")
    expect(h.row(childId)).toMatchObject({ status: "compensating", failure: { code: "CANCELLED" } })
  })

  it("a parent that fails ends its live children as well", async () => {
    const h = harness({ parentSpawn: (context) => ((context.attempt === 1 && !context.variables.second ? { kind: "next", step: "spawn", variables: { second: true }, children: [{ key: "c1", workflowType: "child", workflowVersion: 1, variables: { mode: "spawn" } }] } : { kind: "fail", error: "parent broke" }) as WorkflowStepResult) })
    await h.start("p1")
    await h.tick()
    await h.tick()
    expect(h.row("p1").status).toBe("failed")
    expect(h.row(workflowChildId("p1", "c1")).status).toBe("cancelled")
  })

  it("does not touch another parent's children", async () => {
    const h = harness()
    await h.start("p1")
    await h.start("p2")
    await h.tick()
    await h.store.cancel("p1")
    expect(h.row(workflowChildId("p2", "c1")).status).toBe("pending")
  })
})

describe("child workflows: limits", () => {
  it("refuses a child deeper than maxDepth, and the step fails with CHILD_DEPTH_EXCEEDED", async () => {
    const h = harness()
    await h.start("p1", "parent", { mode: "spawn" })
    for (let index = 0; index < 4; index++) await h.tick({ childWorkflows: { maxDepth: 2 } })
    const child = workflowChildId("p1", "c1")
    expect(h.row(child)).toMatchObject({ depth: 1 })
    expect(h.row(workflowChildId(child, "g1"))).toMatchObject({ depth: 2 })
    const grandchild = workflowChildId(child, "g1")
    // The grandchild is at the limit: its own child is refused and it fails closed.
    expect(h.row(grandchild)).toMatchObject({ status: "failed", failure: { code: "CHILD_DEPTH_EXCEEDED" } })
    expect([...h.store.rows.keys()].some((id) => id.startsWith(`wfchild:${grandchild}`))).toBe(false)
  })

  it("refuses fan-out beyond maxChildrenPerParent atomically: the step's whole result is rolled back", async () => {
    const h = harness()
    await h.start("p1", "parent", { keys: ["a", "b", "c"] })
    await h.tick({ childWorkflows: { maxChildrenPerParent: 2 } })
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_LIMIT_EXCEEDED" } })
    expect([...h.store.rows.keys()]).toEqual(["p1"])
  })

  it("counts children across steps, not per step", async () => {
    const h = harness({ parentSpawn: (context) => ({ kind: "next", step: "spawn", variables: { n: Number(context.variables.n ?? 0) + 1 }, children: [{ key: `k${String(context.variables.n ?? 0)}`, workflowType: "child", workflowVersion: 1, variables: {} }] }) })
    await h.start("p1")
    for (let index = 0; index < 4; index++) await h.tick({ childWorkflows: { maxChildrenPerParent: 2 } })
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_LIMIT_EXCEEDED" } })
    expect([...h.store.rows.keys()].filter((id) => id.startsWith("wfchild:p1:"))).toEqual(["wfchild:p1:k0", "wfchild:p1:k1"])
  })

  it("rejects invalid limits before any I/O", async () => {
    for (const bad of [{ maxDepth: 0 }, { maxDepth: 17 }, { maxDepth: 1.5 }, { maxChildrenPerParent: 0 }, { maxChildrenPerParent: 1001 }, { maxChildrenPerParent: Number.NaN }]) {
      expect(() => resolveWorkflowChildLimits(bad)).toThrow(/childWorkflows/)
    }
    expect(() => resolveWorkflowChildLimits(null as never)).toThrow()
    expect(resolveWorkflowChildLimits({})).toEqual({ maxDepth: 4, maxChildrenPerParent: 32, maxTreeSize: 256 })
    const h = harness()
    await expect(dispatchWorkflows({ store: h.store, registry: createWorkflowRegistry(), workerId: "w", claimLimit: 1, leaseDurationMs: 100, childWorkflows: { maxDepth: 0 } })).rejects.toThrow(/maxDepth/)
  })
})

describe("child workflows: crash and retry", () => {
  it("starts the child exactly once across step retries", async () => {
    let attempts = 0
    const h = harness({
      parentSpawn: (context) => {
        attempts++
        if (context.childResult) return { kind: "complete" }
        if (attempts === 1) throw Object.assign(new Error("transient"), { retryable: true })
        return { kind: "wait", signal: workflowChildSignalName("c1"), children: [{ key: "c1", workflowType: "child", workflowVersion: 1, variables: {} }] }
      },
    })
    await h.start("p1")
    await h.tick()
    expect([...h.store.rows.keys()]).toEqual(["p1"])
    await h.clock.jumpTo(h.clock.current + 120_000)
    await h.tick()
    expect([...h.store.rows.keys()]).toEqual(["p1", "wfchild:p1:c1"])
    expect(attempts).toBe(2)
  })

  it("a commit that loses the lease starts no child; the re-run starts it once", async () => {
    const h = harness()
    await h.start("p1")
    const original = h.store.commitWithChildren.bind(h.store)
    let refuse = true
    h.store.commitWithChildren = async (fence, next, children) => {
      if (refuse) { refuse = false; return false }
      return original(fence, next, children)
    }
    await h.tick()
    expect(h.store.rows.size).toBe(1)
    await h.clock.jumpTo(h.clock.current + 5_000)
    await h.tick()
    expect([...h.store.rows.keys()].filter((id) => id.startsWith("wfchild:"))).toEqual(["wfchild:p1:c1"])
  })

  it("starting the same key twice for one parent is refused, and the second step starts nothing", async () => {
    const h = harness({ parentSpawn: (context) => ((context.variables.again ? { kind: "complete" } : { kind: "next", step: "spawn", variables: { again: true }, children: [{ key: "c1", workflowType: "child", workflowVersion: 1, variables: {} }] }) as WorkflowStepResult) })
    await h.start("p1")
    await h.tick()
    const plans = planWorkflowChildren({ parent: h.row("p1"), parentAuthority: h.row("p1").authority!, children: [{ key: "c1", workflowType: "child", workflowVersion: 1, variables: {} }], limits: { maxDepth: 4, maxChildrenPerParent: 8, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    const claim = (await h.store.claimDue({ workerId: "w", limit: 1, leaseDurationMs: 1000 })).find((entry) => entry.instance.id === "p1")!
    await expect(h.store.commitWithChildren({ instanceId: "p1", revision: claim.instance.revision, fence: claim.fence }, claim.instance, plans)).rejects.toMatchObject({ childCode: "CHILD_KEY_DUPLICATE" })
  })
})

function defineChild(): WorkflowDefinition {
  return defineWorkflow({ type: "child", version: 1, initialStep: "run", decodeVariables: (value) => value as Record<string, unknown>, steps: { run: { name: "run", datasource: "d", execute: async () => ({ kind: "complete" as const }) } } })
}

describe("child workflows: adversarial", () => {
  const start = (extra: Record<string, unknown>): WorkflowChildStart => ({ key: "c1", workflowType: "child", workflowVersion: 1, variables: {}, ...extra })

  it.each([
    ["authority", { authority: testAuthority(SCOPE) }],
    ["executionScope", { executionScope: OTHER_SCOPE }],
    ["scope", { scope: OTHER_SCOPE }],
    ["parentId", { parentId: "someone-else" }],
    ["id", { id: "wfchild:other:c1" }],
    ["depth", { depth: 0 }],
    ["tenantId", { tenantId: "t2" }],
  ])("a child that names %s is malformed: nothing starts and the step fails", async (_name, extra) => {
    const h = harness({ parentSpawn: () => ({ kind: "next", step: "spawn", children: [start(extra)] }) })
    await h.start("p1")
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "INVALID_STEP_RESULT" } })
    expect(h.store.rows.size).toBe(1)
  })

  it.each([
    ["empty", []],
    ["not an array", "c1"],
    ["too many", Array.from({ length: 33 }, (_, index) => start({ key: `k${index}` }))],
    ["duplicate key", [start({}), start({})]],
    ["bad key", [start({ key: "has space" })]],
    ["colon in key", [start({ key: "a:b" })]],
    ["long key", [start({ key: "k".repeat(65) })]],
    ["no type", [start({ workflowType: "" })]],
    ["version zero", [start({ workflowVersion: 0 })]],
    ["variables array", [start({ variables: [] })]],
    ["null child", [null]],
  ])("rejects malformed children: %s", (_name, children) => {
    expect(() => assertWellFormedChildStarts(children, "next")).toThrow(/malformed children/)
  })

  it.each(["complete", "retry", "fail"])("a %s result cannot start children", (kind) => {
    expect(() => assertWellFormedChildStarts([start({})], kind)).toThrow(/cannot start children/)
  })

  it("a child's authority is derived from the parent's: never wider, whatever the step asks", () => {
    const parentAuthority = testAuthority(SCOPE, { revalidation: { kind: "revalidate-on-run", method: "identity-active" }, definitionVersionRule: "exact", definitionVersion: 1 })
    const [plan] = planWorkflowChildren({ parent: { id: "p1", executionScope: SCOPE }, parentAuthority, children: [start({})], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    expect(plan!.authority.revalidation).toEqual(parentAuthority.revalidation)
    expect(plan!.authority.definitionVersionRule).toBe("exact")
    expect(plan!.authority.scope).toEqual(parentAuthority.scope)
    expect(plan!.authority.provenance).toEqual(parentAuthority.provenance)
    expect(plan!.authority.basis).toEqual(parentAuthority.basis)
    expect(plan!.executionScope).toEqual(SCOPE)
  })

  it("plans take the scope from the parent instance, never from the step", () => {
    const [plan] = planWorkflowChildren({ parent: { id: "p1", executionScope: SCOPE }, parentAuthority: testAuthority(SCOPE), children: [start({})], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    expect(plan!.executionScope).toEqual(SCOPE)
    expect(Object.isFrozen(plan)).toBe(true)
  })

  it("a store refuses a forged plan: a literal, a spread copy, a JSON round trip, a cast, a mutated issued plan's copy", async () => {
    const h = harness()
    await h.start("p1")
    const claim = (await h.store.claimDue({ workerId: "w", limit: 1, leaseDurationMs: 1000 }))[0]!
    const fence = { instanceId: "p1", revision: claim.instance.revision, fence: claim.fence }
    const [issued] = planWorkflowChildren({ parent: claim.instance, parentAuthority: claim.instance.authority!, children: [start({})], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    const forgeries: unknown[] = [
      { ...issued },
      JSON.parse(JSON.stringify(issued)),
      { parentId: "p1", key: "c1", childId: "wfchild:p1:c1", workflowType: "child", workflowVersion: 1, initialStep: "run", executionScope: SCOPE, variables: {}, authority: testAuthority(SCOPE), limits: { maxDepth: 99, maxChildrenPerParent: 99, maxTreeSize: 50 } },
      Object.assign(Object.create(Object.getPrototypeOf(issued) as object), issued),
      "wfchild:p1:c1",
    ]
    for (const forged of forgeries) {
      await expect(h.store.commitWithChildren(fence, claim.instance, [forged as WorkflowChildStartPlan])).rejects.toMatchObject({ childCode: "CHILD_PLAN_INVALID" })
    }
    expect([...h.store.rows.keys()]).toEqual(["p1"])
  })

  it("a forged parent id: a plan issued for another parent cannot be committed under this fence", async () => {
    const h = harness()
    await h.start("p1")
    await h.start("p2")
    const claims = await h.store.claimDue({ workerId: "w", limit: 2, leaseDurationMs: 1000 })
    const p1 = claims.find((entry) => entry.instance.id === "p1")!
    const p2 = claims.find((entry) => entry.instance.id === "p2")!
    const [forPlan2] = planWorkflowChildren({ parent: p2.instance, parentAuthority: p2.instance.authority!, children: [start({})], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    await expect(h.store.commitWithChildren({ instanceId: "p1", revision: p1.instance.revision, fence: p1.fence }, p1.instance, [forPlan2!])).rejects.toMatchObject({ childCode: "CHILD_PARENT_MISMATCH" })
    expect([...h.store.rows.keys()].sort()).toEqual(["p1", "p2"])
  })

  it("a stale fencing token starts no child", async () => {
    const h = harness()
    await h.start("p1")
    const first = (await h.store.claimDue({ workerId: "w1", limit: 1, leaseDurationMs: 10 }))[0]!
    h.clock.current += 50
    await h.store.claimDue({ workerId: "w2", limit: 1, leaseDurationMs: 1000 })
    const [plan] = planWorkflowChildren({ parent: first.instance, parentAuthority: first.instance.authority!, children: [start({})], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    expect(await h.store.commitWithChildren({ instanceId: "p1", revision: first.instance.revision, fence: first.fence }, first.instance, [plan!])).toBe(false)
    expect(await h.store.commitWithChildren({ instanceId: "p1", revision: first.instance.revision, fence: workflowFence("p1", "w1", "wrong-token") }, first.instance, [plan!])).toBe(false)
    expect([...h.store.rows.keys()]).toEqual(["p1"])
  })

  it("top-level start refuses ids in the child namespace", async () => {
    const h = harness()
    expect(() => assertStartableWorkflowId("wfchild:p1:c1")).toThrow(/reserved/)
    await expect(h.store.start({ id: "wfchild:p1:c1", workflowType: "child", workflowVersion: 1, executionScope: SCOPE, initialStep: "run", variables: {} })).rejects.toThrow(/reserved/)
    expect(() => assertStartableWorkflowId("wfchildren-are-fine")).not.toThrow()
  })

  it("a delivery cannot use the reserved signal names or ids unless core issued it", async () => {
    const h = harness()
    await h.start("p1")
    await expect(h.store.deliverSignal({ id: "x", instanceId: "p1", name: "workflow.child.c1", payload: {} })).rejects.toThrow(/reserved/)
    await expect(h.store.deliverSignal({ id: "wfchild:p1:c1", instanceId: "p1", name: "go", payload: {} })).rejects.toThrow(/reserved/)
    expect(() => assertWorkflowSignalDeliverable({ id: "ok", name: "go" })).not.toThrow()
    expect(h.store.receipts).toHaveLength(0)
  })

  it("a spoofed child result receipt (planted in the store) fails the resumed step closed", async () => {
    const h = harness()
    await h.start("p1")
    await h.tick()
    // Plant a receipt as a buggy or hostile store could: right name, but the id does not name a child of this parent.
    h.store.receipts.push({ id: "forged", instanceId: "p1", name: "workflow.child.c1", payload: { outcome: "succeeded" }, deliveredAt: new Date() })
    const row = h.row("p1")
    h.store.rows.set("p1", { ...row, status: "pending", resumeSignalId: "forged" })
    await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_RESULT_INVALID", message: "The child workflow result does not match a child of this workflow" } })
  })

  it("builds a result only from an ended child of exactly this parent in its scope", () => {
    const parent = { id: "p1", executionScope: SCOPE }
    const ended = (patch: Partial<WorkflowInstance>): WorkflowInstance => ({
      id: workflowChildId("p1", "c1"), workflowType: "child", workflowVersion: 1, executionScope: SCOPE, status: "succeeded", currentStep: "run", variables: { v: 1 }, stepAttempt: 0, compensationStack: [], waitingSignal: null,
      wakeAt: null, outcome: "succeeded", revision: 3, failure: null, parentId: "p1", childKey: "c1", depth: 1, leaseOwner: null, claimToken: null, leaseExpiresAt: null, createdAt: new Date(), updatedAt: new Date(), ...patch,
    })
    const signal = { id: workflowChildId("p1", "c1"), name: "workflow.child.c1" }
    expect(buildWorkflowChildResult(parent, signal, ended({}))).toEqual({ key: "c1", childId: signal.id, outcome: "succeeded", variables: { v: 1 }, failure: null })
    expect(buildWorkflowChildResult(parent, signal, ended({ status: "compensation_failed", outcome: "failed" }))?.outcome).toBe("failed")
    for (const bad of [
      null, ended({ parentId: "p2" }), ended({ childKey: "c2" }), ended({ executionScope: OTHER_SCOPE }), ended({ status: "running", outcome: null }), ended({ outcome: null }), ended({ id: "wfchild:p1:zz" }), ended({ parentId: null }),
    ]) expect(buildWorkflowChildResult(parent, signal, bad)).toBeNull()
    expect(buildWorkflowChildResult(parent, { id: "other", name: signal.name }, ended({}))).toBeNull()
    expect(buildWorkflowChildResult(parent, { id: signal.id, name: "go" }, ended({}))).toBeNull()
    expect(buildWorkflowChildResult(parent, { id: signal.id, name: "workflow.child.has space" }, ended({}))).toBeNull()
  })

  it("plans fail for a child id longer than the narrowest id column", () => {
    expect(() => planWorkflowChildren({ parent: { id: "p".repeat(80), executionScope: SCOPE }, parentAuthority: testAuthority(SCOPE), children: [start({ key: "k".repeat(30) })], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })).toThrow(/100 bytes/)
  })

  it("an authority created from request provenance that was not core-derived is never accepted as a child's", () => {
    // `createDurableExecutionAuthority` with a different actor would be a wider or different identity; plans never take one from the step.
    const foreign = createDurableExecutionAuthority({ from: { provenance: testAuthority(SCOPE, { actorId: "mallory" }).provenance }, scope: SCOPE, causation: { kind: "workflow", workflowId: "p1" }, basis: { kind: "grant" }, definitionVersion: 1 })
    const parent = testAuthority(SCOPE)
    const [plan] = planWorkflowChildren({ parent: { id: "p1", executionScope: SCOPE }, parentAuthority: parent, children: [start({ })], limits: { maxDepth: 2, maxChildrenPerParent: 2, maxTreeSize: 50 }, definition: () => defineChild(), now: new Date() })
    expect(plan!.authority.provenance.actor.id).toBe(parent.provenance.actor.id)
    expect(plan!.authority.provenance.actor.id).not.toBe(foreign.provenance.actor.id)
  })
})

describe("child workflows: completion, tree size and pinning", () => {
  const spawnThenComplete = (children: WorkflowChildStart[]): Behavior => (context) => (context.variables.again ? { kind: "complete" } : { kind: "next", step: "spawn", variables: { again: true }, children }) as WorkflowStepResult
  const waitThenComplete = (children: WorkflowChildStart[]): Behavior => (context) => (context.childResult ? { kind: "complete" } : context.variables.again ? { kind: "wait", signal: workflowChildSignalName(children[0]!.key) } : { kind: "next", step: "spawn", variables: { again: true }, children }) as WorkflowStepResult
  const stay: Behavior = () => ({ kind: "wait", signal: "never" })
  const one = (key: string, extra: Partial<WorkflowChildStart> = {}): WorkflowChildStart => ({ key, workflowType: "child", workflowVersion: 1, variables: {}, ...extra })

  it("a parent that completes while a child has not ended fails closed, and the failing commit cancels that child", async () => {
    const h = harness({ parentSpawn: spawnThenComplete([one("c1")]), childRun: stay })
    await h.start("p1")
    await h.tick()
    await h.tick()
    const child = workflowChildId("p1", "c1")
    expect(h.row("p1")).toMatchObject({ status: "failed", failure: { code: "CHILD_LIVE_AT_COMPLETION" } })
    expect(h.row(child)).toMatchObject({ status: "cancelled" })
  })

  it("a parent may complete once every child has ended, whatever the outcome", async () => {
    const h = harness({ parentSpawn: waitThenComplete([one("c1"), one("c2")]), childRun: (context) => (context.instanceId.endsWith("c2") ? { kind: "fail", error: "x" } : { kind: "complete" }) })
    await h.start("p1")
    for (let tick = 0; tick < 4; tick++) await h.tick()
    expect(h.row("p1")).toMatchObject({ status: "succeeded" })
  })

  it("the store refuses the commit itself: nothing changes and the claim stays intact", async () => {
    const h = harness({ parentSpawn: spawnThenComplete([one("c1")]), childRun: stay })
    await h.start("p1")
    await h.tick()
    const claim = (await h.store.claimDue({ workerId: "x", limit: 10, leaseDurationMs: 1000 })).find((entry) => entry.instance.id === "p1")
    if (claim === undefined) throw new Error("parent not claimable")
    const fence = { instanceId: "p1", revision: claim.instance.revision, fence: claim.fence }
    const done = { ...claim.instance, status: "succeeded" as const, outcome: "succeeded" as const }
    await expect(h.store.commit(fence, done)).rejects.toMatchObject({ childCode: "CHILD_LIVE_AT_COMPLETION" })
    expect(h.row("p1")).toMatchObject({ revision: claim.instance.revision })
  })

  it("bounds the whole tree, not just each level: the grandchild that would exceed it fails its step", async () => {
    const h = harness()
    await h.start("p1", "parent", { mode: "spawn" })
    for (let tick = 0; tick < 8; tick++) await h.tick({ childWorkflows: { maxTreeSize: 2 } })
    const c1 = workflowChildId("p1", "c1")
    const g1 = workflowChildId(c1, "g1")
    expect(h.row(g1)).toMatchObject({ depth: 2 })
    // c1 and g1 are the tree's two descendants; g1's own child would be the third.
    expect(h.row(g1)).toMatchObject({ status: "failed", failure: { code: "CHILD_TREE_LIMIT_EXCEEDED" } })
    expect(h.store.rows.has(workflowChildId(g1, "g1"))).toBe(false)
  })

  it("starts a child on exactly the version its plan names and runs it there under pinning; an unregistered child version fails the parent's step", async () => {
    const ran: string[] = []
    const v2 = defineWorkflow({ type: "child", version: 2, initialStep: "run", decodeVariables: (value) => value as Record<string, unknown>, steps: { run: { name: "run", datasource: "d", execute: async (context) => { ran.push(`v2:${context.instanceId}`); return { kind: "complete" as const } } } } })
    const h = harness({ parentSpawn: waitThenComplete([one("c1", { workflowVersion: 2 })]), childRun: (context) => { ran.push(`v1:${context.instanceId}`); return { kind: "complete" } }, extra: [v2] })
    await h.start("p1")
    await h.tick({ pinning: true })
    const child = workflowChildId("p1", "c1")
    expect(h.row(child)).toMatchObject({ workflowVersion: 2 })
    expect(h.row(child).authority!.definitionVersion).toBe(2)
    await h.tick({ pinning: true })
    expect(ran).toEqual([`v2:${child}`])

    const missing = harness({ parentSpawn: spawnThenComplete([one("c1", { workflowVersion: 3 })]) })
    await missing.start("p1")
    await missing.tick({ pinning: true })
    expect(missing.row("p1")).toMatchObject({ status: "failed", failure: { code: "INVALID_STEP_RESULT", message: expect.stringContaining("Child workflow is not registered: child@3") } })
    expect([...missing.store.rows.keys()]).toEqual(["p1"])
  })
})

describe("child workflows: dispatcher edges", () => {
  it("a settle failure never blocks the tick and is reported as a warning with the error name only", async () => {
    const h = harness()
    await h.start("p1")
    const events: Array<{ name: string; severity: string; attributes: Record<string, unknown> }> = []
    const store = h.store as unknown as { listUnsettledChildren: () => Promise<never> }
    store.listUnsettledChildren = async () => { throw new RangeError("boom secret") }
    await h.tick({ telemetry: { emit: (event: never) => { events.push(event) } } })
    const failed = events.filter((event) => event.name === "workflow.dispatch.child_settle_failed")
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ severity: "warn" })
    expect(failed[0]!.attributes).toMatchObject({ component: "workflow", errorName: "RangeError" })
    expect(JSON.stringify(failed[0])).not.toContain("secret")
    // dispatch itself still ran
    expect(h.row("p1").status).not.toBe("pending")
  })

  it("without the childWorkflows option nothing is settled and a step that starts children fails with CHILD_WORKFLOWS_DISABLED", async () => {
    const h = harness()
    await h.start("p1")
    const events: Array<{ name: string }> = []
    await h.tick({ childWorkflows: undefined as never, telemetry: { emit: (event: never) => { events.push(event) } } })
    expect(events.some((event) => event.name === "workflow.dispatch.child_settle_failed")).toBe(false)
    expect(h.row("p1").failure?.code).toBe("CHILD_WORKFLOWS_DISABLED")
    expect(h.row("p1").failure?.message).toBe("Child workflows are not enabled on this dispatcher")
  })

  it("the context carries the signal and child result frozen, and none when the wake has neither", async () => {
    const seen: WorkflowStepContext[] = []
    const h = harness({ parentSpawn: (context) => { seen.push(context); return context.childResult ? { kind: "complete" } : { kind: "wait", signal: workflowChildSignalName("c1"), children: [{ key: "c1", workflowType: "child", workflowVersion: 1, variables: { mode: "ok" } }] } } })
    await h.start("p1")
    for (let tick = 0; tick < 4; tick++) await h.tick()
    expect(seen[0]!.childResult).toBeUndefined()
    expect("childResult" in seen[0]!).toBe(false)
    const last = seen[seen.length - 1]!
    expect(last.childResult).toMatchObject({ key: "c1", outcome: "succeeded", failure: null })
    expect(Object.isFrozen(last.childResult)).toBe(true)
    expect(Object.isFrozen(last.childResult!.variables)).toBe(true)
    expect(Object.isFrozen(last.variables)).toBe(true)
    expect(Object.isFrozen(last.executionScope)).toBe(true)
    expect(last.signal?.name).toBe(workflowChildSignalName("c1"))
  })
})
