import { expect, it } from "vitest"
import type { ExecutionScope } from "@xonava/core/domain"
import type { AdminPortsBinding, AdminWorkflowPorts } from "@xonava/core/admin"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows, planWorkflowMigration, type WorkflowAdminPort, type WorkflowRegistry, type WorkflowStore, type WorkflowUpcaster } from "@xonava/core/workflow"
import { authorityFor } from "./executionAuthority.js"
import { adminHarness, interleave, lazyHarness, type AdminEnvironmentDriver } from "./adminStores.js"

const TENANT: ExecutionScope = { kind: "tenant", tenantId: "t1" }
const OTHER: ExecutionScope = { kind: "tenant", tenantId: "t2" }
const decode = (value: unknown) => value as Record<string, unknown>
const toCents: WorkflowUpcaster = { type: "order", from: 1, to: 2, upcast: (value) => { const { amount, ...rest } = value as { amount: number }; return { ...rest, amountCents: amount * 100 } } }

/** What each definition version of the scenarios did, by instance id. */
export type PinningRuns = Map<string, { version: number; variables: unknown }>

/** The registry the operator ports migrate against: `order` versions 1 and 2 and the upcaster between them. */
export function pinningRegistry(versions: readonly number[] = [1, 2], upcasters: readonly WorkflowUpcaster[] = [toCents], runs: PinningRuns = new Map()): WorkflowRegistry {
  const registry = createWorkflowRegistry(upcasters)
  for (const version of versions) {
    registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", decodeVariables: decode, steps: {
      pay: { name: "pay", datasource: "primary", execute: async (context) => { runs.set(context.instanceId, { version, variables: context.variables }); return { kind: "complete" } } },
    } }))
  }
  return registry
}

export interface WorkflowPinningDriver {
  readonly label: string
  readonly store: WorkflowStore & WorkflowAdminPort & { migrateVersion: NonNullable<WorkflowAdminPort["migrateVersion"]> }
  /** The application's binding of the same store, with `registry: pinningRegistry()`. */
  readonly ports: AdminPortsBinding<AdminWorkflowPorts>
  readonly env?: AdminEnvironmentDriver
  reset(): Promise<void>
}

/**
 * Definition pinning against a real store: the dispatcher runs each instance on the version stored with it, holds one whose version is
 * not registered, and an instance moves only through an operator migration that is fenced against workers.
 */
export function defineWorkflowPinningScenarios(driver: WorkflowPinningDriver): void {
  const { store } = driver
  const operator = lazyHarness(() => adminHarness({ workflows: driver.ports }, { scope: TENANT, ...(driver.env === undefined ? {} : { env: driver.env }) }))
  const start = (id: string, options: { version?: number; scope?: ExecutionScope; authority?: ReturnType<typeof authorityFor> } = {}) => store.start({
    id, workflowType: "order", workflowVersion: options.version ?? 1, executionScope: options.scope ?? TENANT, initialStep: "pay", variables: { amount: 5 },
    authority: options.authority ?? authorityFor(options.scope ?? TENANT, { definitionVersion: options.version ?? 1 }),
  })
  const dispatch = (registry: WorkflowRegistry, pinning: boolean, workerId = "w1") => dispatchWorkflows({ store, registry, workerId, claimLimit: 100, leaseDurationMs: 30_000, pinning })
  const migrate = (instanceId: string, toVersion = 2) => operator.run({ action: "workflows.migrate", instanceId, toVersion, confirm: true })

  it(`pinned dispatch runs an instance on the version stored with it and never rewrites it (${driver.label})`, async () => {
    await driver.reset()
    const runs: PinningRuns = new Map()
    await start("pin-1")
    await expect(dispatch(pinningRegistry([1, 2], [toCents], runs), true)).resolves.toMatchObject({ claimed: 1, advanced: 1, deferred: 0, failed: 0 })
    expect(runs.get("pin-1")).toEqual({ version: 1, variables: { amount: 5 } })
    expect(await store.get("pin-1")).toMatchObject({ status: "succeeded", workflowVersion: 1, variables: { amount: 5 } })
  })

  it(`an instance whose pinned version is not registered is held, untouched, and never run on another version (${driver.label})`, async () => {
    await driver.reset()
    const runs: PinningRuns = new Map()
    await start("held-1")
    await start("held-2", { version: 3 })
    const result = await dispatch(pinningRegistry([2], [toCents], runs), true)
    expect(result).toMatchObject({ claimed: 2, deferred: 2, advanced: 0, failed: 0 })
    expect(runs.size).toBe(0)
    expect(await store.get("held-1")).toMatchObject({ workflowVersion: 1, variables: { amount: 5 } })
    expect(await store.get("held-2")).toMatchObject({ workflowVersion: 3, variables: { amount: 5 } })
    expect(["pending", "waiting"]).toContain((await store.get("held-1"))!.status)
  })

  it(`a row written before pinning is pinned to the version it stores: the version the 0.7 dispatcher upcast it to (${driver.label})`, async () => {
    await driver.reset()
    const runs: PinningRuns = new Map()
    await start("legacy-1")
    // The pre-pinning dispatcher upcasts to the newest version when it claims; make it stop after persisting the upcast row.
    const legacy = createWorkflowRegistry([toCents])
    for (const version of [1, 2]) legacy.register(defineWorkflow({ type: "order", version, initialStep: "pay", decodeVariables: decode, steps: { pay: { name: "pay", datasource: "primary", execute: async (context) => { runs.set(context.instanceId, { version, variables: context.variables }); return { kind: "next", step: "pay", variables: { amountCents: 500, again: version } } } } } }))
    await dispatchWorkflows({ store, registry: legacy, workerId: "old", claimLimit: 100, leaseDurationMs: 30_000 })
    expect(runs.get("legacy-1")).toEqual({ version: 2, variables: { amountCents: 500 } })
    expect(await store.get("legacy-1")).toMatchObject({ workflowVersion: 2, status: "pending", variables: { amountCents: 500, again: 2 } })
    // A pinned worker that only has version 1 holds it; one that has version 2 runs it there.
    const v1Runs: PinningRuns = new Map()
    expect(await dispatch(pinningRegistry([1], [], v1Runs), true, "v1-only")).toMatchObject({ deferred: 1, advanced: 0 })
    expect(v1Runs.size).toBe(0)
    expect(await store.get("legacy-1")).toMatchObject({ workflowVersion: 2, variables: { amountCents: 500, again: 2 } })
  })

  it(`an operator migration upcasts, is audited, and the instance then runs on the new version only (${driver.label})`, async () => {
    await driver.reset()
    const runs: PinningRuns = new Map()
    await start("mig-1")
    const before = (await store.get("mig-1"))!
    expect(await migrate("mig-1")).toEqual({ applied: true, fromVersion: 1, toVersion: 2 })
    expect(await store.get("mig-1")).toMatchObject({ workflowVersion: 2, variables: { amountCents: 500 }, status: "pending", currentStep: "pay", revision: before.revision + 1, leaseOwner: null })
    expect((await store.get("mig-1"))!.variables).not.toHaveProperty("amount")
    expect(driver.env === undefined ? 1 : await driver.env.auditRows("admin.workflows.migrate")).toBe(1)
    // Migrating again is refused: the instance is on version 2 now.
    await expect(migrate("mig-1")).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    expect(await store.get("mig-1")).toMatchObject({ workflowVersion: 2 })
    await expect(dispatch(pinningRegistry([1, 2], [toCents], runs), true)).resolves.toMatchObject({ claimed: 1, advanced: 1 })
    expect(runs.get("mig-1")).toEqual({ version: 2, variables: { amountCents: 500 } })
    expect(await store.get("mig-1")).toMatchObject({ status: "succeeded", workflowVersion: 2 })
  })

  it(`a migration is refused for a downgrade, a no-op, an unregistered target and a missing upcaster, writing nothing (${driver.label})`, async () => {
    await driver.reset()
    await start("bad-1")
    await start("bad-2", { version: 2 })
    await expect(migrate("bad-1", 3)).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    await expect(migrate("bad-1", 1)).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    await expect(migrate("bad-2", 1)).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    await expect(migrate("missing")).rejects.toMatchObject({ code: "NOT_FOUND" })
    const noUpcaster = lazyHarness(() => adminHarness({ workflows: { ...driver.ports, bind: (persistence) => ({ ...driver.ports.bind(persistence), registry: pinningRegistry([1, 2], []) }) } }, { scope: TENANT, ...(driver.env === undefined ? {} : { env: driver.env }) }))
    await expect(noUpcaster.run({ action: "workflows.migrate", instanceId: "bad-1", toVersion: 2, confirm: true })).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    expect(await store.get("bad-1")).toMatchObject({ workflowVersion: 1, variables: { amount: 5 } })
    expect(await store.get("bad-2")).toMatchObject({ workflowVersion: 2 })
  })

  it(`a migration needs an authority that allows the target version, stays in the operator's scope, and skips terminal instances (${driver.label})`, async () => {
    await driver.reset()
    await start("auth-1", { authority: authorityFor(TENANT, { definitionVersionRule: "exact" }) })
    await start("auth-2")
    await start("auth-3", { scope: OTHER })
    expect(await migrate("auth-1")).toMatchObject({ applied: false, reason: "AUTHORITY_DEFINITION_VERSION_MISMATCH" })
    await expect(migrate("auth-3")).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await store.cancel("auth-2")).toBe(true)
    expect(await migrate("auth-2")).toMatchObject({ applied: false, reason: "INVALID_STATE", status: "cancelled" })
    for (const id of ["auth-1", "auth-2", "auth-3"]) expect((await store.get(id))!.workflowVersion).toBe(1)
  })

  it(`a forged plan is refused by the store and changes nothing (${driver.label})`, async () => {
    await driver.reset()
    const instance = await start("forge-1")
    const plan = planWorkflowMigration({ instance, registry: pinningRegistry(), toVersion: 2 })
    for (const forged of [{ ...plan }, JSON.parse(JSON.stringify(plan)), Object.freeze({ ...plan })]) await expect(store.migrateVersion(forged as never)).rejects.toThrow(/issued by planWorkflowMigration/)
    expect(await store.get("forge-1")).toMatchObject({ workflowVersion: 1, variables: { amount: 5 } })
  })

  it(`a migration planned before a worker claimed the instance is not applied, and one racing the claim never leaves a run on the wrong version (${driver.label})`, async () => {
    await driver.reset()
    const runs: PinningRuns = new Map()
    const instance = await start("race-1")
    const stale = planWorkflowMigration({ instance, registry: pinningRegistry(), toVersion: 2 })
    // The operator read the instance, then a worker claimed it before the write.
    const raced = lazyHarness(() => adminHarness({ workflows: { ...driver.ports, bind: (persistence) => { const ports = driver.ports.bind(persistence); return { ...ports, store: interleave(ports.store, "get", "after", async () => { await store.claimDue({ workerId: "w9", limit: 100, leaseDurationMs: 30_000 }) }) } } } }, { scope: TENANT, ...(driver.env === undefined ? {} : { env: driver.env }) }))
    expect(await raced.run({ action: "workflows.migrate", instanceId: "race-1", toVersion: 2, confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await store.migrateVersion(stale)).toBe(false)
    expect(await store.get("race-1")).toMatchObject({ workflowVersion: 1, leaseOwner: "w9", variables: { amount: 5 } })
    void runs
  })

  it(`concurrent migration and dispatch: every instance ends consistent, on the version it ran on (${driver.label})`, async () => {
    await driver.reset()
    const ids = Array.from({ length: 12 }, (_value, index) => `conc-${index}`)
    const runs: PinningRuns = new Map()
    const plans = new Map<string, ReturnType<typeof planWorkflowMigration>>()
    for (const id of ids) plans.set(id, planWorkflowMigration({ instance: await start(id), registry: pinningRegistry(), toVersion: 2 }))
    const registry = pinningRegistry([1, 2], [toCents], runs)
    const [applied] = await Promise.all([
      Promise.all(ids.map((id) => store.migrateVersion(plans.get(id)!))),
      dispatch(registry, true, "w-a"),
      dispatch(registry, true, "w-b"),
    ])
    for (const [index, id] of ids.entries()) {
      const row = (await store.get(id))!
      const ran = runs.get(id)
      // An instance that ran finished on exactly the version it ran on; one that did not run was not touched by a worker.
      if (ran === undefined) expect(["pending", "waiting"], id).toContain(row.status)
      else { expect(row.status, id).toBe("succeeded"); expect(row.workflowVersion, id).toBe(ran.version) }
      // A migration that applied is a version 2 row with upcast state; one that did not left version 1 and its original state.
      if (applied[index]) { expect(row.workflowVersion, id).toBe(2); expect(ran === undefined || ran.version === 2, id).toBe(true) }
      else expect(row.workflowVersion, id).toBe(1)
      expect(row.variables, id).toEqual(row.workflowVersion === 2 ? { amountCents: 500 } : { amount: 5 })
    }
    // A plan applies at most once, however many operators race with it.
    const idle = ids.find((id, index) => !applied[index] && runs.get(id) === undefined)
    if (idle !== undefined) expect((await Promise.all([store.migrateVersion(plans.get(idle)!), store.migrateVersion(plans.get(idle)!), store.migrateVersion(plans.get(idle)!)])).filter(Boolean).length).toBeLessThanOrEqual(1)
  })
}
