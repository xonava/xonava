import { describe, expect, it, vi } from "vitest"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import { DurableExecutionAuthorityError } from "../../security/durableExecutionAuthority"
import { defineWorkflow } from "../workflowDefinition"
import { WorkflowStateError, WorkflowVersionError } from "../workflowErrors"
import { WORKFLOW_MIGRATABLE_STATUSES, assertIssuedWorkflowMigrationPlan, isIssuedWorkflowMigrationPlan, planWorkflowMigration, startRegisteredWorkflow } from "../workflowMigration"
import { createWorkflowRegistry } from "../workflowRegistry"
import type { WorkflowInstance, WorkflowStepDefinition, WorkflowUpcaster } from "../types"

const scope = { kind: "tenant", tenantId: "t1" } as const
const at = new Date("2026-10-01T00:00:00.000Z")
const decode = (value: unknown) => value as Record<string, unknown>
const step = (name: string, extra: Partial<WorkflowStepDefinition> = {}): WorkflowStepDefinition => ({ name, datasource: "primary", execute: async () => ({ kind: "complete" }), ...extra })
const toCents: WorkflowUpcaster = { type: "order", from: 1, to: 2, upcast: (value) => { const { amount, ...rest } = value as { amount: number }; return { ...rest, amountCents: amount * 100 } } }
const identity = (from: number): WorkflowUpcaster => ({ type: "order", from, to: from + 1, upcast: (value) => value })

function registry(versions: readonly number[] = [1, 2], upcasters: readonly WorkflowUpcaster[] = [toCents, identity(2)]) {
  const result = createWorkflowRegistry(upcasters)
  for (const version of versions) result.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: step("pay", { compensate: async () => undefined }), ship: step("ship") }, decodeVariables: decode }))
  return result
}

function instance(overrides: Partial<WorkflowInstance> = {}): WorkflowInstance {
  return {
    id: "wf-1", workflowType: "order", workflowVersion: 1, executionScope: scope, status: "waiting", currentStep: "pay", variables: { amount: 5 },
    stepAttempt: 0, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 3, leaseOwner: null, claimToken: null, leaseExpiresAt: null,
    createdAt: at, updatedAt: at, authority: testAuthority(scope), ...overrides,
  }
}

describe("planWorkflowMigration", () => {
  it("upcasts the variables through every step of the chain and records the revision it was read at", () => {
    const plan = planWorkflowMigration({ instance: instance(), registry: registry([1, 2, 3], [toCents, identity(2)]), toVersion: 3 })
    expect(plan).toEqual({ instanceId: "wf-1", workflowType: "order", fromVersion: 1, toVersion: 3, expectedRevision: 3, variables: { amountCents: 500 } })
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.isFrozen(plan.variables)).toBe(true)
    expect(isIssuedWorkflowMigrationPlan(plan)).toBe(true)
  })

  it("is deterministic and does not touch the instance", () => {
    const original = instance()
    const first = planWorkflowMigration({ instance: original, registry: registry(), toVersion: 2 })
    const second = planWorkflowMigration({ instance: original, registry: registry(), toVersion: 2 })
    expect(first).toEqual(second)
    expect(original.variables).toEqual({ amount: 5 })
    expect(original.workflowVersion).toBe(1)
  })

  it.each(WORKFLOW_MIGRATABLE_STATUSES)("accepts a %s instance", (status) => {
    expect(planWorkflowMigration({ instance: instance({ status }), registry: registry(), toVersion: 2 }).toVersion).toBe(2)
  })

  it.each(["compensating", "succeeded", "failed", "cancelled", "compensation_failed"] as const)("refuses a %s instance", (status) => {
    expect(() => planWorkflowMigration({ instance: instance({ status }), registry: registry(), toVersion: 2 })).toThrow(WorkflowStateError)
  })

  it("refuses to migrate to an older version or to the version it is on", () => {
    const current = instance({ workflowVersion: 2, variables: { amountCents: 1 } })
    expect(() => planWorkflowMigration({ instance: current, registry: registry(), toVersion: 1 })).toThrow('Workflow migration refused: order@2 cannot move down to 1, because upcasters only go forward. Fix: choose a higher target version.')
    expect(() => planWorkflowMigration({ instance: current, registry: registry(), toVersion: 2 })).toThrow(/already on order@2/)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number])("refuses the target version %s", (toVersion) => {
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry(), toVersion })).toThrow(WorkflowVersionError)
  })

  it("refuses a target that is not registered, even when an upcaster chain exists", () => {
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry([1]), toVersion: 2 })).toThrow(/Workflow migration refused: order@2 is not registered\. Fix: register that definition version/)
  })

  it("refuses a migration without an upcaster", () => {
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry([1, 2], []), toVersion: 2 })).toThrow('Workflow upcast refused: there is no upcaster for order@1->2, so stored state cannot move forward. Fix: register an upcaster for that step.')
    // A gap in the chain is refused as well: 1->2 exists but 2->3 does not.
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry([1, 2, 3], [toCents]), toVersion: 3 })).toThrow('Workflow upcast refused: there is no upcaster for order@2->3, so stored state cannot move forward. Fix: register an upcaster for that step.')
  })

  it("refuses upcast state the target does not decode", () => {
    const strict = createWorkflowRegistry([toCents])
    strict.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: decode }))
    strict.register(defineWorkflow({ type: "order", version: 2, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: () => { throw new Error("bad shape") } }))
    expect(() => planWorkflowMigration({ instance: instance(), registry: strict, toVersion: 2 })).toThrow("bad shape")
  })

  it("refuses upcast state that exceeds the durable size limit", () => {
    const big: WorkflowUpcaster = { type: "order", from: 1, to: 2, upcast: () => ({ blob: "x".repeat(70_000) }) }
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry([1, 2], [big]), toVersion: 2 })).toThrow(/durable bytes/)
  })

  it("refuses when the target does not define the current step or cannot compensate a step it would run", () => {
    const narrow = createWorkflowRegistry([identity(1)])
    narrow.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: decode }))
    narrow.register(defineWorkflow({ type: "order", version: 2, initialStep: "ship", steps: { ship: step("ship"), audit: step("audit") }, decodeVariables: decode }))
    expect(() => planWorkflowMigration({ instance: instance({ currentStep: "pay" }), registry: narrow, toVersion: 2 })).toThrow('Workflow migration refused: order@2 does not define the current step "pay", so the instance could not continue. Fix: keep the step in the new version, or move the instance when it is at a step both versions define.')
    expect(() => planWorkflowMigration({ instance: instance({ currentStep: "ship", compensationStack: ["ship"] }), registry: narrow, toVersion: 2 })).toThrow('Workflow migration refused: order@2 cannot compensate step "ship", which the instance already ran. Fix: keep the step with a compensate handler in the new version.')
    expect(() => planWorkflowMigration({ instance: instance({ currentStep: "ship", compensationStack: ["gone"] }), registry: narrow, toVersion: 2 })).toThrow('Workflow migration refused: order@2 cannot compensate step "gone", which the instance already ran. Fix: keep the step with a compensate handler in the new version.')
    // An inherited property is not a step.
    expect(() => planWorkflowMigration({ instance: instance({ currentStep: "constructor" }), registry: narrow, toVersion: 2 })).toThrow(/does not define the current step/)
  })

  it("never widens the instance's authority: an exact authority cannot move versions, and one without authority cannot be migrated", () => {
    const exact = instance({ authority: testAuthority(scope, { definitionVersionRule: "exact" }) })
    expect(() => planWorkflowMigration({ instance: exact, registry: registry(), toVersion: 2 })).toThrow(DurableExecutionAuthorityError)
    expect(() => planWorkflowMigration({ instance: instance({ authority: null }), registry: registry(), toVersion: 2 })).toThrow(expect.objectContaining({ code: "AUTHORITY_MISSING" }))
    expect(() => planWorkflowMigration({ instance: instance({ authority: testAuthority({ kind: "tenant", tenantId: "t2" }) }), registry: registry(), toVersion: 2 })).toThrow(expect.objectContaining({ code: "AUTHORITY_SCOPE_MISMATCH" }))
  })

  it("does not call the upcasters of a refused plan", () => {
    const upcast = vi.fn((value: unknown) => value)
    const probe = registry([1, 2], [{ type: "order", from: 1, to: 2, upcast }])
    expect(() => planWorkflowMigration({ instance: instance({ status: "succeeded" }), registry: probe, toVersion: 2 })).toThrow()
    expect(() => planWorkflowMigration({ instance: instance({ authority: null }), registry: probe, toVersion: 2 })).toThrow()
    expect(upcast).not.toHaveBeenCalled()
  })

  it("the plan's variables are a snapshot: later changes to the upcaster's output do not reach it", () => {
    const shared: Record<string, unknown> = { amountCents: 1 }
    const plan = planWorkflowMigration({ instance: instance(), registry: registry([1, 2], [{ type: "order", from: 1, to: 2, upcast: () => shared }]), toVersion: 2 })
    shared.amountCents = 999
    expect(plan.variables).toEqual({ amountCents: 1 })
  })
})

describe("planWorkflowMigration refusal details", () => {
  it("names the status in the state error", () => {
    try { planWorkflowMigration({ instance: instance({ status: "failed" }), registry: registry(), toVersion: 2 }); expect.unreachable() } catch (error) {
      expect(error).toBeInstanceOf(WorkflowStateError)
      expect((error as Error).message).toBe("A failed workflow instance cannot be migrated")
      expect((error as WorkflowStateError).details).toEqual({ status: "failed" })
    }
  })

  it("rejects a bad target with a message, and a version of zero is not a version", () => {
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry(), toVersion: 0 })).toThrow("Workflow target version must be a positive integer")
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry(), toVersion: 1.5 })).toThrow("Workflow target version must be a positive integer")
    expect(() => planWorkflowMigration({ instance: instance(), registry: registry(), toVersion: 1 })).toThrow("already on order@1")
  })

  it("refuses a downcast to exactly the previous version", () => {
    const current = instance({ workflowVersion: 3, variables: { amountCents: 1 } })
    expect(() => planWorkflowMigration({ instance: current, registry: registry([1, 2, 3]), toVersion: 2 })).toThrow('Workflow migration refused: order@3 cannot move down to 2, because upcasters only go forward. Fix: choose a higher target version.')
  })

  it("reports an unregistered target before the authority is consulted", () => {
    const exact = instance({ authority: testAuthority(scope, { definitionVersionRule: "exact" }) })
    expect(() => planWorkflowMigration({ instance: exact, registry: registry([1]), toVersion: 2 })).toThrow('Workflow migration refused: order@2 is not registered. Fix: register that definition version before migrating to it.')
  })

  it("refuses a registry that resolves a different definition than it holds", () => {
    const real = registry()
    const liar = { ...real, get: real.get, decode: (type: string, from: number, vars: unknown, to?: number) => ({ ...real.decode(type, from, vars, to), definition: real.get("order", 1)! }) } as unknown as ReturnType<typeof registry>
    expect(() => planWorkflowMigration({ instance: instance(), registry: liar, toVersion: 2 })).toThrow("resolved order@2 inconsistently")
  })

  it("accepts a compensation stack the target can compensate", () => {
    const plan = planWorkflowMigration({ instance: instance({ currentStep: "ship", compensationStack: ["pay"] }), registry: registry(), toVersion: 2 })
    expect(plan.toVersion).toBe(2)
    expect(() => planWorkflowMigration({ instance: instance({ currentStep: "ship", compensationStack: ["ship"] }), registry: registry(), toVersion: 2 })).toThrow('Workflow migration refused: order@2 cannot compensate step "ship", which the instance already ran. Fix: keep the step with a compensate handler in the new version.')
  })

  it("only snapshots plain data: a decoded value that is not plain data is refused", () => {
    const withDate = createWorkflowRegistry([identity(1)])
    withDate.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: decode }))
    withDate.register(defineWorkflow({ type: "order", version: 2, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: () => ({ at: new Date(0) }) }))
    expect(() => planWorkflowMigration({ instance: instance(), registry: withDate, toVersion: 2 })).toThrow(/Date instances/)
    const accessor = createWorkflowRegistry([identity(1)])
    accessor.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: decode }))
    accessor.register(defineWorkflow({ type: "order", version: 2, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: () => Object.defineProperty({}, "x", { enumerable: true, get: () => 1 }) }))
    expect(() => planWorkflowMigration({ instance: instance(), registry: accessor, toVersion: 2 })).toThrow()
  })

  it("treats non-objects and spread copies of a plan as not issued", () => {
    const plan = planWorkflowMigration({ instance: instance(), registry: registry(), toVersion: 2 })
    for (const value of [null, undefined, 1, "plan", () => plan, { ...plan }, JSON.parse(JSON.stringify(plan)), Object.freeze({ ...plan }), Object.create(plan)]) {
      expect(isIssuedWorkflowMigrationPlan(value)).toBe(false)
      expect(() => assertIssuedWorkflowMigrationPlan(value)).toThrow()
    }
  })
})

describe("a migration plan cannot be forged", () => {
  const issued = () => planWorkflowMigration({ instance: instance(), registry: registry(), toVersion: 2 })
  const forgeries: ReadonlyArray<readonly [string, () => unknown]> = [
    ["a literal", () => ({ instanceId: "wf-1", workflowType: "order", fromVersion: 1, toVersion: 2, expectedRevision: 3, variables: {} })],
    ["a frozen literal", () => Object.freeze({ instanceId: "wf-1", workflowType: "order", fromVersion: 1, toVersion: 2, expectedRevision: 3, variables: {} })],
    ["a spread copy", () => Object.freeze({ ...issued() })],
    ["a JSON round trip", () => JSON.parse(JSON.stringify(issued()))],
    ["a structured clone", () => structuredClone(issued())],
    ["a prototype-linked object", () => Object.freeze(Object.create(issued()))],
    ["null", () => null],
    ["a string", () => "plan"],
  ]
  it.each(forgeries)("refuses %s", (_name, build) => {
    expect(isIssuedWorkflowMigrationPlan(build())).toBe(false)
    expect(() => assertIssuedWorkflowMigrationPlan(build())).toThrow(/issued by planWorkflowMigration/)
  })
  it("accepts the issued plan", () => { expect(() => assertIssuedWorkflowMigrationPlan(issued())).not.toThrow() })
})

describe("startRegisteredWorkflow", () => {
  const input = (overrides: Record<string, unknown> = {}) => ({ id: "wf-9", workflowType: "order", workflowVersion: 2, executionScope: scope, initialStep: "pay", variables: {}, ...overrides })
  it("starts an instance on a registered version and step", async () => {
    const store = { start: vi.fn(async () => instance()) }
    await startRegisteredWorkflow({ store, registry: registry() }, input())
    expect(store.start).toHaveBeenCalledTimes(1)
  })
  it("refuses an unregistered version or type and an undefined initial step before the store is called", async () => {
    const store = { start: vi.fn(async () => instance()) }
    await expect(startRegisteredWorkflow({ store, registry: registry([1]) }, input())).rejects.toThrow(/Workflow start refused: order@2 is not registered\. Fix: register that definition version/)
    await expect(startRegisteredWorkflow({ store, registry: registry() }, input({ workflowType: "other" }))).rejects.toThrow(WorkflowVersionError)
    await expect(startRegisteredWorkflow({ store, registry: registry() }, input({ initialStep: "constructor" }))).rejects.toThrow(/does not define the initial step/)
    await expect(startRegisteredWorkflow({ store, registry: registry() }, input({ initialStep: "nope" }))).rejects.toThrow(WorkflowVersionError)
    expect(store.start).not.toHaveBeenCalled()
  })
})
