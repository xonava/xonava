import { expect, it } from "vitest"
import type { AdminPortsBinding, AdminSequencePorts, AdminTemporalPorts, AdminWorkflowPorts } from "@xonava/core/admin"
import { ConfigurationError, type ExecutionScope } from "@xonava/core/domain"
import type { WorkflowStore } from "@xonava/core/workflow"
import { adminHarness, lazyHarness, type AdminEnvironmentDriver } from "./adminStores.js"

const DAY = 86_400_000
const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }

export interface RetentionAdminDriver {
  readonly label: string
  readonly env?: AdminEnvironmentDriver
  readonly workflows: {
    readonly store: WorkflowStore
    readonly ports: AdminPortsBinding<AdminWorkflowPorts>
    reset(): Promise<void>
    /** Moves the last update of these instances `days` into the past. */
    age(ids: readonly string[], days: number): Promise<void>
    ids(): Promise<string[]>
  }
  readonly temporal: AdminPortsBinding<AdminTemporalPorts>
  readonly sequence: {
    readonly ports: AdminPortsBinding<AdminSequencePorts>
    /** Replaces the counter rows of the sequence `invoice` with one row per period. */
    seed(periods: readonly string[]): Promise<void>
    periods(): Promise<string[]>
  }
  /** Whether the dialect runs these prunes. D1 plans no batch for them and refuses every one, before touching a row. */
  readonly refused?: boolean
}

/**
 * The workflow-instance, temporal-history and sequence prunes through the admin runner on the real stores: what they delete, the
 * audit record of each batch, that a dry run changes and audits nothing, and (D1) that an atomic-batch provider refuses them all.
 */
export function defineRetentionAdminScenarios(driver: RetentionAdminDriver): void {
  const harness = lazyHarness(() => adminHarness({ workflows: driver.workflows.ports, temporal: driver.temporal, sequence: driver.sequence.ports }, { scope: PLATFORM, ...(driver.env === undefined ? {} : { env: driver.env }) }))
  const { store } = driver.workflows
  const seedInstances = async () => {
    await driver.workflows.reset()
    for (const id of ["old-done", "new-done", "old-live"]) await store.start({ id, workflowType: "order", workflowVersion: 1, executionScope: PLATFORM, initialStep: "pay", variables: {} })
    expect(await store.cancel("old-done", new Date())).toBe(true)
    expect(await store.cancel("new-done", new Date())).toBe(true)
    await driver.workflows.age(["old-done", "old-live"], 3)
  }

  if (driver.refused === true) {
    it(`refuses the instance, temporal and sequence prunes without touching a row, even as a dry run (${driver.label})`, async () => {
      await seedInstances()
      for (const action of [{ action: "workflows.prune-instances", olderThanMs: DAY }, { action: "temporal.prune", olderThanMs: DAY }, { action: "sequence.prune", name: "invoice", keepPeriods: 2 }]) {
        await expect(harness.run({ ...action, confirm: true }), String(action.action)).rejects.toBeInstanceOf(ConfigurationError)
        await expect(harness.run({ ...action, dryRun: true }), `${String(action.action)} dry run`).rejects.toBeInstanceOf(ConfigurationError)
      }
      expect((await driver.workflows.ids()).sort()).toEqual(["new-done", "old-done", "old-live"])
      expect(harness.audits).toHaveLength(0)
    })
    return
  }

  it(`prunes only finished instances older than the window, and audits the batches (${driver.label})`, async () => {
    await seedInstances()
    const result = await harness.run({ action: "workflows.prune-instances", olderThanMs: DAY, confirm: true })
    expect(result).toMatchObject({ target: "workflow-instances", deleted: 1, stoppedBy: "drained" })
    expect((await driver.workflows.ids()).sort()).toEqual(["new-done", "old-live"])
    expect(harness.audits.filter((record) => record.action === "admin.workflows.prune-instances").length).toBeGreaterThanOrEqual(1)
    if (driver.env !== undefined) expect(await driver.env.auditRows("admin.workflows.prune-instances")).toBeGreaterThanOrEqual(1)
  })

  it(`a dry run reads nothing, deletes nothing and writes no audit record (${driver.label})`, async () => {
    await seedInstances()
    await driver.sequence.seed(["2029-01", "2029-02", "2029-03"])
    const before = driver.env === undefined ? 0 : await driver.env.auditRows("admin.workflows.prune-instances")
    const audited = harness.audits.length
    expect(await harness.run({ action: "workflows.prune-instances", olderThanMs: DAY, dryRun: true })).toMatchObject({ dryRun: true, stoppedBy: "dry-run", deleted: 0 })
    expect(await harness.run({ action: "sequence.prune", name: "invoice", keepPeriods: 2, dryRun: true })).toMatchObject({ dryRun: true, deleted: 0 })
    expect(await harness.run({ action: "temporal.prune", olderThanMs: DAY, dryRun: true })).toMatchObject({ dryRun: true, deleted: 0 })
    expect((await driver.workflows.ids()).sort()).toEqual(["new-done", "old-done", "old-live"])
    expect(await driver.sequence.periods()).toEqual(["2029-01", "2029-02", "2029-03"])
    expect(harness.audits.slice(audited).filter((record) => !record.action.includes("prune")).length).toBe(0)
    expect(harness.audits.slice(audited).filter((record) => record.action.includes("prune") && !record.action.startsWith("admin.")).length).toBe(0)
    if (driver.env !== undefined) expect(await driver.env.auditRows("admin.workflows.prune-instances")).toBe(before)
  })

  it(`prunes the closed periods of a sequence and keeps the last ones, and runs an empty temporal prune (${driver.label})`, async () => {
    // The harness clock is the real clock: keep the current period and the one before it, whatever month the test runs in.
    const now = new Date()
    const period = (back: number) => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}` }
    await driver.sequence.seed([period(3), period(2), period(1), period(0)])
    expect(await harness.run({ action: "sequence.prune", name: "invoice", keepPeriods: 2, confirm: true })).toMatchObject({ target: "sequence:invoice", deleted: 2, stoppedBy: "drained" })
    expect(await driver.sequence.periods()).toEqual([period(1), period(0)])
    expect(await harness.run({ action: "temporal.prune", olderThanMs: DAY, confirm: true })).toMatchObject({ target: "temporal-history", deleted: 0 })
  })
}
