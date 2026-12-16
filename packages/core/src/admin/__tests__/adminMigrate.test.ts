import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ForbiddenError, NotFoundError, ValidationError } from "../../domain"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import { defineWorkflow } from "../../workflow/workflowDefinition"
import { createWorkflowRegistry } from "../../workflow/workflowRegistry"
import type { WorkflowStepDefinition, WorkflowUpcaster } from "../../workflow/types"
import { createAdminRunner, defineOperationsConfig, type AdminChangeResult } from ".."
import { harness, patched, portsOf, workflow } from "./adminFixtures"

const scope = { kind: "tenant", tenantId: "t1" } as const
const step = (name: string): WorkflowStepDefinition => ({ name, datasource: "primary", execute: async () => ({ kind: "complete" }) })
const toCents: WorkflowUpcaster = { type: "order", from: 1, to: 2, upcast: (value) => { const { amount, ...rest } = value as { amount: number }; return { ...rest, amountCents: amount * 100 } } }

function registry(upcasters: readonly WorkflowUpcaster[] = [toCents], versions: readonly number[] = [1, 2]) {
  const result = createWorkflowRegistry(upcasters)
  for (const version of versions) result.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: (value) => value as Record<string, unknown> }))
  return result
}

const pinned = (id = "w1", overrides = {}) => workflow(id, { authority: testAuthority(scope), ...overrides })
const migrate = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) => createAdminRunner(h.config).run({ action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true, ...extra })

describe("workflows.migrate", () => {
  it("moves the instance to the newer version through the upcasters, and audits it", async () => {
    const h = harness({ workflowSeed: [pinned()], registry: registry() })
    expect(await migrate(h)).toEqual({ applied: true, fromVersion: 1, toVersion: 2 })
    expect(h.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 2, variables: { amountCents: 100 }, revision: 2 })
    expect(h.audits[0]).toMatchObject({ action: "admin.workflows.migrate", resourceType: "workflow", resourceId: "w1" })
    expect(JSON.stringify(h.audits[0])).toContain("toVersion")
    expect(JSON.stringify(h.audits[0])).toContain("fromVersion")
  })

  it("needs confirmation and a positive integer target", async () => {
    const h = harness({ workflowSeed: [pinned()], registry: registry() })
    await expect(createAdminRunner(h.config).run({ action: "workflows.migrate", instanceId: "w1", toVersion: 2 })).rejects.toBeInstanceOf(ValidationError)
    for (const toVersion of [0, -1, 1.5, "2", null, Number.NaN]) await expect(migrate(h, { toVersion })).rejects.toBeInstanceOf(ValidationError)
    await expect(migrate(h, { toVersion: undefined })).rejects.toBeInstanceOf(ValidationError)
    expect(h.workflows.admin.migrateVersion).not.toHaveBeenCalled()
  })

  it("refuses a target that is not registered, a downgrade, a no-op and a missing upcaster as validation errors, writing nothing", async () => {
    const cases: Array<[string, ReturnType<typeof registry>, number, Record<string, unknown>?]> = [
      ["unregistered", registry([toCents], [1]), 2],
      ["downgrade", registry(), 1, { workflowVersion: 2 }],
      ["same version", registry(), 1],
      ["no upcaster", registry([]), 2],
    ]
    for (const [name, reg, toVersion, overrides] of cases) {
      const h = harness({ workflowSeed: [pinned("w1", overrides)], registry: reg })
      await expect(migrate(h, { toVersion }), name).rejects.toBeInstanceOf(ValidationError)
      expect(h.workflows.admin.migrateVersion, name).not.toHaveBeenCalled()
      expect(h.audits, name).toHaveLength(0)
    }
  })

  it("does not apply to an instance that is terminal or compensating", async () => {
    for (const status of ["succeeded", "failed", "cancelled", "compensation_failed", "compensating"] as const) {
      const h = harness({ workflowSeed: [pinned("w1", { status })], registry: registry() })
      expect(await migrate(h)).toEqual({ applied: false, reason: "INVALID_STATE", status })
      expect(h.workflows.admin.migrateVersion).not.toHaveBeenCalled()
    }
  })

  it("does not apply when the authority does not allow the target version, or the instance has none", async () => {
    const exact = harness({ workflowSeed: [pinned("w1", { authority: testAuthority(scope, { definitionVersionRule: "exact" }) })], registry: registry() })
    expect(await migrate(exact)).toMatchObject({ applied: false, reason: "AUTHORITY_DEFINITION_VERSION_MISMATCH" })
    const none = harness({ workflowSeed: [workflow("w1")], registry: registry() })
    expect(await migrate(none)).toMatchObject({ applied: false, reason: "AUTHORITY_MISSING" })
    expect(exact.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 1, revision: 1 })
  })

  it("reports not applied, and changes nothing, when a worker holds the lease or the revision moved", async () => {
    const h = harness({ workflowSeed: [pinned("w1", { leaseOwner: "w", claimToken: "c", leaseExpiresAt: new Date("2031-01-01T00:00:00.000Z") })], registry: registry() })
    expect(await migrate(h)).toEqual({ applied: false, reason: "INVALID_STATE", status: "waiting" })
    expect(h.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 1, revision: 1 })
    // The store sees a revision other than the one planned (a claim between the read and the write).
    const raced = harness({ workflowSeed: [pinned()], registry: registry() })
    const real = raced.workflows.admin.migrateVersion!
    raced.workflows.admin.migrateVersion = vi.fn(async (plan, now) => { raced.workflows.instances.set("w1", { ...raced.workflows.instances.get("w1")!, revision: 9 }); return real(plan, now) })
    expect(await migrate(raced)).toEqual({ applied: false, reason: "INVALID_STATE", status: "waiting" })
    expect(raced.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 1, revision: 9 })
  })

  it("is not found for an unknown instance and, for a tenant operator, for another tenant's", async () => {
    const h = harness({ workflowSeed: [pinned("w1")], registry: registry() })
    await expect(migrate(h, { instanceId: "nope" })).rejects.toBeInstanceOf(NotFoundError)
    const other = harness({ scope: { kind: "tenant", tenantId: "t2" }, workflowSeed: [pinned("w1")], registry: registry() })
    await expect(migrate(other)).rejects.toBeInstanceOf(NotFoundError)
    expect(other.workflows.admin.migrateVersion).not.toHaveBeenCalled()
  })

  it("is decided by the application's authorizer like every other mutation", async () => {
    const h = harness({ workflowSeed: [pinned()], registry: registry(), authorize: () => ({ allowed: false }) })
    await expect(migrate(h)).rejects.toBeInstanceOf(ForbiddenError)
    expect(h.workflows.admin.migrateVersion).not.toHaveBeenCalled()
    // A mutation needs a plan; an allow without one is refused (strict mutation authority).
    const noPlan = harness({ workflowSeed: [pinned()], registry: registry(), authorize: () => ({ allowed: true }) })
    await expect(migrate(noPlan)).rejects.toBeDefined()
    expect(noPlan.workflows.admin.migrateVersion).not.toHaveBeenCalled()
    expect(noPlan.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 1 })
  })

  it("is refused, before any write, when the environment cannot write the audit record in the same transaction", async () => {
    const h = harness({ workflowSeed: [pinned()], registry: registry(), auditSink: false })
    await expect(migrate(h)).rejects.toBeDefined()
    expect(h.workflows.admin.migrateVersion).not.toHaveBeenCalled()
    expect(h.workflows.instances.get("w1")).toMatchObject({ workflowVersion: 1 })
  })

  it("is unavailable without a registry or a migration port", async () => {
    const noRegistry = harness({ workflowSeed: [pinned()] })
    await expect(migrate(noRegistry)).rejects.toBeInstanceOf(ConfigurationError)
    await expect(migrate(noRegistry)).rejects.toThrow(/no workflow registry/)
    const base = harness({ workflowSeed: [pinned()], registry: registry() })
    const { migrateVersion: _drop, ...admin } = base.workflows.admin
    const config = defineOperationsConfig({ ...base.config, workflows: patched(base.config.workflows, { admin }) })
    await expect(createAdminRunner(config).run({ action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true })).rejects.toThrow(/no workflow migration port/)
    // Reads and the other workflow actions are unaffected.
    expect(await createAdminRunner(config).run({ action: "workflows.get", instanceId: "w1" })).toMatchObject({ workflowVersion: 1 })
  })

  it("validates the ports it is given", () => {
    const base = harness({ registry: registry() })
    expect(() => defineOperationsConfig({ ...base.config })).not.toThrow()
    const run = (patch: Record<string, unknown>) => createAdminRunner(defineOperationsConfig({ ...base.config, workflows: patched(base.config.workflows, patch) })).run({ action: "workflows.list" })
    return Promise.all([
      expect(run({ registry: {} })).rejects.toThrow(/workflows.registry.get must be a function/),
      expect(run({ admin: { ...portsOf(base.config.workflows).admin, migrateVersion: "x" } })).rejects.toThrow(/workflows.admin.migrateVersion must be a function/),
    ])
  })

  it("refuses an unavailable migration before the operator is resolved or the authorizer is asked", async () => {
    const authorize = vi.fn(() => ({ allowed: true as const }))
    const noRegistry = harness({ workflowSeed: [pinned()], authorize })
    await expect(migrate(noRegistry)).rejects.toThrow('The operations config exposes no workflow registry, so workflows.migrate is unavailable. Fix: add the workflow registry to the operations config.')
    expect(noRegistry.operators).toHaveLength(0)
    expect(authorize).not.toHaveBeenCalled()
    const base = harness({ workflowSeed: [pinned()], registry: registry(), authorize })
    const { migrateVersion: _drop, ...admin } = base.workflows.admin
    const config = defineOperationsConfig({ ...base.config, workflows: patched(base.config.workflows, { admin }) })
    await expect(createAdminRunner(config).run({ action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true })).rejects.toThrow('The operations config exposes no workflow migration port, so workflows.migrate is unavailable. Fix: use workflow admin ports that implement migrateVersion.')
    expect(base.operators).toHaveLength(0)
    expect(authorize).not.toHaveBeenCalled()
  })

  it("rethrows a failure that is not a refusal instead of reporting it as a validation error", async () => {
    const broken = createWorkflowRegistry([toCents])
    broken.register(defineWorkflow({ type: "order", version: 1, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: (value) => value as Record<string, unknown> }))
    broken.register(defineWorkflow({ type: "order", version: 2, initialStep: "pay", steps: { pay: step("pay") }, decodeVariables: () => { throw new RangeError("boom") } }))
    const h = harness({ workflowSeed: [pinned()], registry: broken })
    const error = await migrate(h).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RangeError)
    expect(error).not.toBeInstanceOf(ValidationError)
    expect(h.workflows.admin.migrateVersion).not.toHaveBeenCalled()
  })

  it("carries the refusal message to the operator and reports the instance's own status", async () => {
    const h = harness({ workflowSeed: [pinned("w1", { workflowVersion: 2 })], registry: registry() })
    await expect(migrate(h, { toVersion: 1 })).rejects.toThrow('Workflow migration refused: order@2 cannot move down to 1, because upcasters only go forward. Fix: choose a higher target version.')
    const exact = harness({ workflowSeed: [pinned("w1", { status: "running", authority: testAuthority(scope, { definitionVersionRule: "exact" }) })], registry: registry() })
    expect(await migrate(exact)).toEqual({ applied: false, reason: "AUTHORITY_DEFINITION_VERSION_MISMATCH", status: "running" })
  })
})
