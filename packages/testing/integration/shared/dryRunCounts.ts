import { expect, it } from "vitest"
import type { AdminPortsBinding, AdminSequencePorts, AdminTemporalPorts } from "@xonava/core/admin"
import { ConfigurationError, type ExecutionScope } from "@xonava/core/domain"
import { outboxClaimFence } from "@xonava/core/events"
import type { TemporalHistoryStore } from "@xonava/core/temporal"
import { adminHarness, lazyHarness, type AdminEnvironmentDriver, type JobAdminDriver, type OutboxAdminDriver, type WorkflowAdminDriver } from "./adminStores.js"

import { outboxRecordFor, OUTBOX_KEYS } from "./deliveryStoreDifferentialModel.js"

const DAY = 86_400_000
const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }
const SCOPE = "s"

export interface DryRunCountDriver {
  readonly label: string
  readonly env?: AdminEnvironmentDriver
  readonly jobs: JobAdminDriver
  readonly outbox: OutboxAdminDriver
  readonly workflows: WorkflowAdminDriver
  readonly temporal: { readonly ports: AdminPortsBinding<AdminTemporalPorts>; readonly store: TemporalHistoryStore; reset(): Promise<void> }
  readonly sequence: { readonly ports: AdminPortsBinding<AdminSequencePorts>; seed(periods: readonly string[]): Promise<void> }
  /** The rows of one table, for "a dry run changed nothing". */
  rows(table: "jobs" | "job_progress" | "workflow_signals" | "workflows" | "temporal_revisions" | "temporal_snapshots" | "sequences" | "outbox_delivery_records"): Promise<number>
  /** Three progress rows whose job does not exist, which the progress prune selects. */
  seedOrphanProgress(): Promise<void>
  /** Moves every closed signal receipt and every finished workflow instance into the past, with the database's own SQL. */
  ageWorkflows(days: number): Promise<void>
  /** Actions this database cannot run at all (D1 plans no batch for them): refused as a real run and as a dry run, touching nothing. */
  readonly unsupported?: readonly string[]
}

interface Case {
  readonly name: string
  readonly action: Record<string, unknown>
  readonly tables: readonly Parameters<DryRunCountDriver["rows"]>[0][]
  seed(): Promise<void>
}

/**
 * Every admin prune that can count: on a real database the dry run reports exactly what the real run then deletes, and the dry run
 * changes no table and writes no audit record. The outbox table prune refuses a dry run instead (its selection needs the delivery
 * store's state of each row).
 */
export function defineDryRunCountScenarios(driver: DryRunCountDriver): void {
  const harness = lazyHarness(() => adminHarness({ jobs: driver.jobs.ports, workflows: driver.workflows.ports, outbox: driver.outbox.ports, temporal: driver.temporal.ports, sequence: driver.sequence.ports }, { scope: PLATFORM, ...(driver.env === undefined ? {} : { env: driver.env }) }))
  const now = new Date()
  const period = (back: number) => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}` }

  const seedInstances = async () => {
    await driver.workflows.reset()
    for (const id of ["a", "b", "c", "live"]) await driver.workflows.store.start({ id, workflowType: "order", workflowVersion: 1, executionScope: PLATFORM, initialStep: "pay", variables: {} })
    for (const id of ["a", "b", "c"]) await driver.workflows.store.cancel(id, new Date())
  }

  const cases: readonly Case[] = [
    {
      name: "jobs.prune", action: { action: "jobs.prune", olderThanMs: DAY }, tables: ["jobs"],
      seed: async () => {
        await driver.jobs.reset()
        const requester = { scope: "platform", actorId: "u" } as const
        for (let n = 0; n < 3; n += 1) {
          const job = await driver.jobs.store.enqueue({ requester, job: { executionScope: { kind: "platform", platformKey: "default" }, jobType: "dry.run", jobVersion: 1, payload: {}, runAt: new Date(0), maxAttempts: 3 } })
          await driver.jobs.store.cancel({ jobId: job.id, requester })
        }
        await driver.jobs.store.enqueue({ requester, job: { executionScope: { kind: "platform", platformKey: "default" }, jobType: "dry.run", jobVersion: 1, payload: {}, runAt: new Date(0), maxAttempts: 3 } })
        await driver.jobs.ageFinishedJobs!(3)
      },
    },
    { name: "jobs.prune-progress", action: { action: "jobs.prune-progress" }, tables: ["job_progress"], seed: async () => { await driver.jobs.reset(); await driver.seedOrphanProgress() } },
    {
      name: "workflows.prune-signals", action: { action: "workflows.prune-signals", olderThanMs: DAY }, tables: ["workflow_signals"],
      seed: async () => {
        await driver.workflows.reset()
        for (const id of ["a", "b"]) {
          await driver.workflows.store.start({ id, workflowType: "order", workflowVersion: 1, executionScope: PLATFORM, initialStep: "pay", variables: {} })
          await driver.workflows.store.deliverSignal({ id: `sig-${id}`, instanceId: id, name: "go", payload: {} })
          await driver.workflows.store.cancel(id, new Date())
        }
        await driver.ageWorkflows(3)
      },
    },
    { name: "workflows.prune-instances", action: { action: "workflows.prune-instances", olderThanMs: DAY }, tables: ["workflows"], seed: async () => { await seedInstances(); await driver.ageWorkflows(3) } },
    {
      name: "temporal.prune", action: { action: "temporal.prune", olderThanMs: DAY }, tables: ["temporal_revisions", "temporal_snapshots"],
      seed: async () => {
        await driver.temporal.reset()
        const old = new Date(Date.now() - 5 * DAY)
        const resource = { scopeId: SCOPE, entityType: "doc", entityId: "d1" }
        await driver.temporal.store.append({ ...resource, occurredAt: old, kind: "created", state: {} } as never)
        await driver.temporal.store.saveSnapshot({ ...resource, revision: 1, occurredAt: old, state: {} } as never)
        await driver.temporal.store.append({ ...resource, occurredAt: new Date(old.getTime() + 1000), kind: "updated", state: {} } as never)
        await driver.temporal.store.saveSnapshot({ ...resource, revision: 2, occurredAt: new Date(old.getTime() + 1000), state: {} } as never)
      },
    },
    { name: "sequence.prune", action: { action: "sequence.prune", name: "invoice", keepPeriods: 2 }, tables: ["sequences"], seed: () => driver.sequence.seed([period(4), period(3), period(2), period(1), period(0)]) },
    {
      name: "outbox.prune", action: { action: "outbox.prune", publishedTtlMs: 10 }, tables: ["outbox_delivery_records"],
      seed: async () => {
        await driver.outbox.reset()
        for (const cell of [0, 1, 3]) {
          await driver.outbox.store.append(outboxRecordFor(cell))
          if (cell === 3) continue
          const claimed = await driver.outbox.store.claim(OUTBOX_KEYS[cell]!, "w1", 60_000)
          await driver.outbox.store.markPublished(OUTBOX_KEYS[cell]!, outboxClaimFence(claimed!)!)
        }
        await new Promise((resolve) => setTimeout(resolve, 40))
      },
    },
  ]

  const supported = cases.filter((c) => !driver.unsupported?.includes(c.name))
  if (driver.unsupported !== undefined) {
    it.each(cases.filter((c) => driver.unsupported!.includes(c.name)).map((c) => [c.name, c] as const))(`%s: refused here as a real run and as a dry run, with a Fix, touching nothing (${driver.label})`, async (_name, c) => {
      await c.seed()
      const counts = async () => Promise.all(c.tables.map((table) => driver.rows(table)))
      const before = await counts()
      for (const mode of [{ dryRun: true }, { confirm: true }]) await expect(harness.run({ ...c.action, ...mode })).rejects.toThrow(/Fix:/)
      expect(await counts()).toEqual(before)
    })
  }

  it.each(supported.map((c) => [c.name, c] as const))(`%s: the dry-run count is what the real run then deletes, and the dry run changes nothing (${driver.label})`, async (_name, c) => {
    await c.seed()
    const counts = async () => Promise.all(c.tables.map((table) => driver.rows(table)))
    const before = await counts()
    const audited = harness.audits.length
    const preview = await harness.run({ ...c.action, dryRun: true }) as { wouldDelete: number; dryRun: boolean }
    expect(preview.dryRun).toBe(true)
    expect(preview.wouldDelete).toBeGreaterThan(0)
    expect(await counts()).toEqual(before)
    expect(harness.audits.length).toBe(audited)
    const real = await harness.run({ ...c.action, confirm: true }) as { deleted: number }
    expect(real.deleted).toBe(preview.wouldDelete)
    expect((await counts()).reduce((sum, n) => sum + n, 0)).toBe(before.reduce((sum, n) => sum + n, 0) - real.deleted)
  })

  it(`stops counting at the cap, and says so (${driver.label})`, async () => {
    const count = (driver.jobs.store as { countPrunable?: (request: { completedTtlMs: number; limit: number; cap: number }) => Promise<unknown> }).countPrunable?.bind(driver.jobs.store)
    if (count === undefined) return
    await cases[0]!.seed()
    expect(await count({ completedTtlMs: DAY, limit: 1, cap: 2 })).toEqual({ count: 2, capped: true })
    expect(await count({ completedTtlMs: DAY, limit: 1, cap: 4 })).toEqual({ count: 3, capped: false })
  })

  it(`outbox.prune-table refuses a dry run with a Fix (${driver.label})`, async () => {
    await expect(harness.run({ action: "outbox.prune-table", olderThanMs: DAY, dryRun: true })).rejects.toThrow(ConfigurationError)
  })
}
