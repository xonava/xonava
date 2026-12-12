import { describe, expect, it, vi } from "vitest"
import { workflowFence } from "../../execution/__tests__/fenceFixtures"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import type { TelemetryEvent } from "../../telemetry/telemetry"
import { defineWorkflow } from "../workflowDefinition"
import { dispatchWorkflows, type WorkflowDispatcherClock } from "../workflowDispatcher"
import { WorkflowDefinitionError } from "../workflowErrors"
import { assertIssuedWorkflowMigrationPlan, planWorkflowMigration, type WorkflowMigrationPlan } from "../workflowMigration"
import { createWorkflowRegistry } from "../workflowRegistry"
import type { WorkflowClaim, WorkflowInstance, WorkflowStepDefinition, WorkflowUpcaster } from "../types"
import type { WorkflowFence, WorkflowStore } from "../store"

const scope = { kind: "tenant", tenantId: "t1" } as const
const start = new Date("2026-10-01T00:00:00.000Z").getTime()

class Clock implements WorkflowDispatcherClock {
  current = start
  now(): Date { return new Date(this.current) }
  setTimeout(): unknown { return 0 }
  clearTimeout(): void { /* timers never fire in these tests */ }
}

/** Claims count an attempt and bump the revision; commits are fenced; `migrateVersion` is the same compare-and-set the SQL stores run. */
class MemoryStore implements WorkflowStore {
  readonly rows = new Map<string, WorkflowInstance>()
  #token = 0
  constructor(private readonly clock: Clock) {}
  add(id: string, overrides: Partial<WorkflowInstance> = {}): void {
    const at = this.clock.now()
    this.rows.set(id, { id, workflowType: "order", workflowVersion: 1, executionScope: scope, status: "pending", currentStep: "pay", variables: { amount: 5 }, stepAttempt: 0, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 0, leaseOwner: null, claimToken: null, leaseExpiresAt: null, createdAt: at, updatedAt: at, failure: null, authority: testAuthority(scope), ...overrides })
  }
  async start(): Promise<WorkflowInstance> { throw new Error("unused") }
  async get(id: string) { return this.rows.get(id) ?? null }
  async claimDue(args: { workerId: string; limit: number; leaseDurationMs: number }): Promise<readonly WorkflowClaim[]> {
    const now = this.clock.current
    const due = [...this.rows.values()].filter((row) => (row.status === "pending" || (row.status === "waiting" && row.wakeAt !== null && row.wakeAt.getTime() <= now)) && (row.leaseExpiresAt === null || row.leaseExpiresAt.getTime() <= now)).slice(0, args.limit)
    return due.map((row) => {
      const claimToken = `token-${++this.#token}`
      const claimed: WorkflowInstance = { ...row, status: row.status === "waiting" ? "pending" : row.status, leaseOwner: args.workerId, claimToken, leaseExpiresAt: new Date(now + args.leaseDurationMs), stepAttempt: row.stepAttempt + 1, revision: row.revision + 1 }
      this.rows.set(row.id, claimed)
      return { instance: claimed, fence: workflowFence(claimed.id, args.workerId, claimToken) }
    })
  }
  #current(fence: WorkflowFence): WorkflowInstance | undefined {
    const row = this.rows.get(fence.instanceId)
    return row && row.leaseOwner === fence.fence.owner && row.claimToken === fence.fence.token && row.revision === fence.revision && row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > this.clock.current ? row : undefined
  }
  async assertLease(fence: WorkflowFence) { return this.#current(fence) !== undefined }
  async renewLease(fence: WorkflowFence) { return this.#current(fence) !== undefined }
  async commit(fence: WorkflowFence, next: WorkflowInstance) {
    const row = this.#current(fence)
    if (!row) return false
    this.rows.set(next.id, { ...next, revision: row.revision + 1, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    return true
  }
  async deliverSignal() { return { delivered: false, duplicate: false } }
  async cancel() { return false }
  async migrateVersion(plan: WorkflowMigrationPlan): Promise<boolean> {
    assertIssuedWorkflowMigrationPlan(plan)
    const row = this.rows.get(plan.instanceId)
    const free = row !== undefined && (row.leaseExpiresAt === null || row.leaseExpiresAt.getTime() <= this.clock.current)
    if (!row || !free || row.revision !== plan.expectedRevision || row.workflowVersion !== plan.fromVersion || !["pending", "running", "waiting"].includes(row.status)) return false
    this.rows.set(row.id, { ...row, workflowVersion: plan.toVersion, variables: plan.variables, revision: row.revision + 1, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    return true
  }
}

const toCents: WorkflowUpcaster = { type: "order", from: 1, to: 2, upcast: (value) => { const { amount, ...rest } = value as { amount: number }; return { ...rest, amountCents: amount * 100 } } }
const decode = (value: unknown) => value as Record<string, unknown>

function build(versions: readonly number[] = [1, 2], options: { readonly pinning?: boolean } = {}) {
  const clock = new Clock()
  const store = new MemoryStore(clock)
  const registry = createWorkflowRegistry([toCents])
  const ran: Array<{ readonly version: number; readonly variables: unknown }> = []
  for (const version of versions) {
    const pay: WorkflowStepDefinition = { name: "pay", datasource: "primary", execute: async (context) => { ran.push({ version, variables: context.variables }); return { kind: "complete" } } }
    registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay }, decodeVariables: decode }))
  }
  const events: TelemetryEvent[] = []
  const dispatch = (extra: Record<string, unknown> = {}) => dispatchWorkflows({ store, registry, workerId: "w", claimLimit: 5, leaseDurationMs: 600, stepTimeoutMs: 50, clock, telemetry: { emit: (event: TelemetryEvent) => { events.push(event) } }, ...options, ...extra })
  return { clock, store, registry, ran, events, dispatch }
}

describe("definition pinning", () => {
  it("runs an instance on the version it is pinned to, even when a newer one is registered, and never upcasts it", async () => {
    const { store, ran, dispatch } = build([1, 2], { pinning: true })
    store.add("wf")
    await expect(dispatch()).resolves.toMatchObject({ claimed: 1, advanced: 1, failed: 0, deferred: 0 })
    expect(ran).toEqual([{ version: 1, variables: { amount: 5 } }])
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 1, status: "succeeded", variables: { amount: 5 } })
  })

  it("without pinning the same instance is upcast to the newest version (0.7 behaviour is unchanged)", async () => {
    const { store, ran, dispatch } = build([1, 2], { pinning: false })
    store.add("wf")
    await dispatch()
    expect(ran).toEqual([{ version: 2, variables: { amountCents: 500 } }])
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 2 })
  })

  it("is off unless asked for", async () => {
    const { store, ran, dispatch } = build([1, 2])
    store.add("wf")
    await dispatch()
    expect(ran[0]!.version).toBe(2)
  })

  it("holds an instance whose pinned version is not registered and never runs it on another version", async () => {
    // v2 is registered, v1 is not: the instance is pinned to v1.
    const { store, ran, events, dispatch } = build([2], { pinning: true })
    store.add("wf", { workflowVersion: 1, stepAttempt: 1 })
    const result = await dispatch()
    expect(result).toMatchObject({ claimed: 1, deferred: 1, advanced: 0, failed: 0 })
    expect(ran).toEqual([])
    // Held: the attempt is given back and the row keeps its version and variables.
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 1, variables: { amount: 5 }, status: "waiting", stepAttempt: 1, wakeAt: new Date(start + 600) })
    expect(events).toContainEqual(expect.objectContaining({ name: "workflow.dispatch.version_deferred", attributes: expect.objectContaining({ workflowVersion: 1, pinned: true }) }))
  })

  it("holds an instance pinned to a version newer than any this worker registered", async () => {
    const { store, ran, dispatch } = build([1], { pinning: true })
    store.add("wf", { workflowVersion: 3 })
    await expect(dispatch()).resolves.toMatchObject({ deferred: 1, advanced: 0 })
    expect(ran).toEqual([])
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 3 })
  })

  it("holds an instance of an unknown type", async () => {
    const { store, ran, dispatch } = build([1, 2], { pinning: true })
    store.add("wf", { workflowType: "refund" })
    await expect(dispatch()).resolves.toMatchObject({ deferred: 1 })
    expect(ran).toEqual([])
  })

  it("an instance held by one worker is run by a worker that has its version", async () => {
    const { clock, store, registry, ran, dispatch } = build([2], { pinning: true })
    store.add("wf", { workflowVersion: 1 })
    await dispatch()
    expect(ran).toEqual([])
    const old = createWorkflowRegistry()
    old.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async (context) => { ran.push({ version: 1, variables: context.variables }); return { kind: "complete" } } } }, decodeVariables: decode }))
    expect(registry.get("order", 1)).toBeUndefined()
    clock.current += 10_000
    await dispatch({ registry: old, workerId: "old" })
    expect(ran).toEqual([{ version: 1, variables: { amount: 5 } }])
  })

  it("rejects a non-boolean pinning option", async () => {
    const { dispatch } = build()
    await expect(dispatch({ pinning: "yes" })).rejects.toThrow("Workflow pinning must be a boolean")
  })

  it("moves to a newer version only through an explicit migration, then runs there", async () => {
    const { store, registry, ran, dispatch } = build([1, 2], { pinning: true })
    store.add("wf", { status: "waiting", wakeAt: new Date(start + 60_000) })
    expect(await store.migrateVersion(planWorkflowMigration({ instance: (await store.get("wf"))!, registry, toVersion: 2 }))).toBe(true)
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 2, variables: { amountCents: 500 }, revision: 1, status: "waiting" })
    store.rows.set("wf", { ...store.rows.get("wf")!, status: "pending", wakeAt: null })
    await dispatch()
    expect(ran).toEqual([{ version: 2, variables: { amountCents: 500 } }])
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 2, status: "succeeded" })
  })
})

describe("migration against dispatch is fenced", () => {
  it("a migration planned before a worker claimed the instance is not applied", async () => {
    const { store, registry, ran, dispatch } = build([1, 2], { pinning: true })
    store.add("wf")
    const plan = planWorkflowMigration({ instance: (await store.get("wf"))!, registry, toVersion: 2 })
    await dispatch()
    expect(await store.migrateVersion(plan)).toBe(false)
    expect(ran).toEqual([{ version: 1, variables: { amount: 5 } }])
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 1 })
  })

  it("a migration is not applied while a live lease holds the instance, and the holder's commit then still succeeds on its own version", async () => {
    const { clock, store, registry } = build([1, 2], { pinning: true })
    store.add("wf")
    const [claim] = await store.claimDue({ workerId: "w", limit: 1, leaseDurationMs: 600 })
    const held = (await store.get("wf"))!
    // A plan made from a stale read (the revision before the claim) and one made from the claimed row are both refused.
    const stale = planWorkflowMigration({ instance: { ...held, revision: held.revision - 1 }, registry, toVersion: 2 })
    const fresh = planWorkflowMigration({ instance: held, registry, toVersion: 2 })
    expect(await store.migrateVersion(stale)).toBe(false)
    expect(await store.migrateVersion(fresh)).toBe(false)
    expect(await store.commit({ instanceId: "wf", revision: claim!.instance.revision, fence: claim!.fence }, { ...claim!.instance, status: "succeeded", outcome: "succeeded" })).toBe(true)
    expect(clock.current).toBe(start)
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 1, status: "succeeded" })
  })

  it("a worker whose claim predates a migration cannot commit over it", async () => {
    const { clock, store, registry } = build([1, 2], { pinning: true })
    store.add("wf")
    const [claim] = await store.claimDue({ workerId: "w", limit: 1, leaseDurationMs: 600 })
    // The lease lapses (a stalled worker), then an operator migrates.
    clock.current += 601
    const plan = planWorkflowMigration({ instance: (await store.get("wf"))!, registry, toVersion: 2 })
    expect(await store.migrateVersion(plan)).toBe(true)
    expect(await store.commit({ instanceId: "wf", revision: claim!.instance.revision, fence: claim!.fence }, { ...claim!.instance, status: "succeeded", outcome: "succeeded" })).toBe(false)
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 2, status: "pending", variables: { amountCents: 500 } })
  })

  it("a plan applies once: replaying it after it applied changes nothing", async () => {
    const { store, registry } = build([1, 2], { pinning: true })
    store.add("wf")
    const plan = planWorkflowMigration({ instance: (await store.get("wf"))!, registry, toVersion: 2 })
    expect(await store.migrateVersion(plan)).toBe(true)
    const after = store.rows.get("wf")
    expect(await store.migrateVersion(plan)).toBe(false)
    expect(store.rows.get("wf")).toBe(after)
  })

  it("a forged plan is refused by the store", async () => {
    const { store } = build([1, 2], { pinning: true })
    store.add("wf")
    await expect(store.migrateVersion({ instanceId: "wf", workflowType: "order", fromVersion: 1, toVersion: 2, expectedRevision: 0, variables: { amountCents: 1 } })).rejects.toThrow(/issued by planWorkflowMigration/)
    expect(store.rows.get("wf")).toMatchObject({ workflowVersion: 1 })
    void vi
  })
})

describe("differential: pinned dispatch agrees with the unpinned dispatcher", () => {
  const settled = (row: WorkflowInstance) => ({ status: row.status, workflowVersion: row.workflowVersion, variables: row.variables, currentStep: row.currentStep, outcome: row.outcome })

  it("on an instance already at the newest version, both modes produce the same row and run the same step", async () => {
    const results = []
    for (const pinning of [false, true]) {
      const { store, ran, dispatch } = build([1, 2], { pinning })
      store.add("wf", { workflowVersion: 2, variables: { amountCents: 500 } })
      await dispatch()
      results.push({ row: settled(store.rows.get("wf")!), ran })
    }
    expect(results[1]).toEqual(results[0])
  })

  it("explicit migration followed by a pinned run ends where the unpinned upcast-on-claim run does", async () => {
    const legacy = build([1, 2], { pinning: false })
    legacy.store.add("wf")
    await legacy.dispatch()
    const migrated = build([1, 2], { pinning: true })
    migrated.store.add("wf")
    expect(await migrated.store.migrateVersion(planWorkflowMigration({ instance: (await migrated.store.get("wf"))!, registry: migrated.registry, toVersion: 2 }))).toBe(true)
    await migrated.dispatch()
    expect(settled(migrated.store.rows.get("wf")!)).toEqual(settled(legacy.store.rows.get("wf")!))
    expect(migrated.ran).toEqual(legacy.ran)
  })
})
