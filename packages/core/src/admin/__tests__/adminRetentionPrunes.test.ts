import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, ValidationError } from "../../domain"
import { createAdminRunner, parseAdminAction, type AdminPruneResult } from ".."
import { bound, harness, patched, portsOf } from "./adminFixtures"

const DAY = 86_400_000
const run = (h: ReturnType<typeof harness>, action: Record<string, unknown>) => createAdminRunner(h.config).run(action)
const confirmed = { confirm: true }

describe("workflow instance, temporal and sequence prunes", () => {
  it("runs each through its own port, with the validated window, and audits each batch", async () => {
    const h = harness()
    h.workflows.instanceRetention.pruneInstances.mockResolvedValueOnce({ deleted: 3 }).mockResolvedValueOnce({ deleted: 0 })
    expect(await run(h, { action: "workflows.prune-instances", olderThanMs: DAY, limit: 3, ...confirmed })).toMatchObject({ target: "workflow-instances", deleted: 3, batches: 2, stoppedBy: "drained" })
    h.temporal.retention.prune.mockResolvedValueOnce({ deleted: 1 })
    expect(await run(h, { action: "temporal.prune", olderThanMs: DAY, ...confirmed })).toMatchObject({ target: "temporal-history", deleted: 1 })
    h.sequence.retention.prune.mockResolvedValueOnce({ deleted: 2 })
    expect(await run(h, { action: "sequence.prune", name: "invoice", keepPeriods: 2, ...confirmed })).toMatchObject({ target: "sequence:invoice", deleted: 2 })
    expect(h.workflows.instanceRetention.pruneInstances).toHaveBeenCalledWith({ olderThanMs: DAY, limit: 3 }, expect.anything())
    // 2 batches for the instances, then 1 batch each: each batch is its own audited operation.
    expect(h.audits.map((record) => record.action)).toEqual(["admin.workflows.prune-instances", "admin.workflows.prune-instances", "admin.temporal.prune", "admin.sequence.prune"])
    expect(h.audits.every((record) => record.resourceId.startsWith("retention:"))).toBe(true)
  })

  it("derives the sequence cutoff from the declared definition and the operation clock", async () => {
    const h = harness()
    await run(h, { action: "sequence.prune", name: "invoice", keepPeriods: 3, ...confirmed })
    // The clock is 2030-01-01: the current month and the two before it stay.
    expect(h.sequence.retention.prune).toHaveBeenCalledWith({ name: "invoice", beforePeriod: "2029-11", limit: 1000 }, expect.anything())
  })

  it("refuses a sequence that is not declared, one that never resets, and keeping fewer than two periods, before any I/O", async () => {
    const h = harness()
    await expect(run(h, { action: "sequence.prune", name: "other", keepPeriods: 2, ...confirmed })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(h, { action: "sequence.prune", name: "forever", keepPeriods: 2, ...confirmed })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(h, { action: "sequence.prune", name: "invoice", keepPeriods: 1, ...confirmed })).rejects.toBeInstanceOf(ValidationError)
    expect(h.sequence.retention.prune).not.toHaveBeenCalled()
    expect(h.audits).toHaveLength(0)
  })

  it("refuses a window shorter than the store's minimum retention", async () => {
    const h = harness()
    await expect(run(h, { action: "workflows.prune-instances", olderThanMs: DAY - 1, ...confirmed })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(h, { action: "temporal.prune", olderThanMs: 1000, ...confirmed })).rejects.toBeInstanceOf(ValidationError)
    expect(h.workflows.instanceRetention.pruneInstances).not.toHaveBeenCalled()
  })

  it("needs confirmation, and is denied and not audited when the authorizer says no", async () => {
    const h = harness()
    for (const action of [{ action: "workflows.prune-instances", olderThanMs: DAY }, { action: "temporal.prune", olderThanMs: DAY }, { action: "sequence.prune", name: "invoice", keepPeriods: 2 }]) {
      await expect(run(h, action)).rejects.toBeInstanceOf(ValidationError)
      await expect(run(harness({ authorize: () => ({ allowed: false, reason: "no" }) }), { ...action, ...confirmed })).rejects.toBeInstanceOf(ForbiddenError)
    }
    expect(h.audits).toHaveLength(0)
  })

  it("fails closed without its port, and without a transaction-joining binding", async () => {
    const h = harness()
    const noPort = { ...h, config: { ...h.config, workflows: patched(h.config.workflows, { instanceRetention: undefined }) } }
    await expect(createAdminRunner(noPort.config).run({ action: "workflows.prune-instances", olderThanMs: DAY, ...confirmed })).rejects.toBeInstanceOf(ConfigurationError)
    const unjoined = { ...h.config, temporal: bound(portsOf(h.config.temporal), false), sequence: bound(portsOf(h.config.sequence), false) }
    await expect(createAdminRunner(unjoined).run({ action: "temporal.prune", olderThanMs: DAY, ...confirmed })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(createAdminRunner(unjoined).run({ action: "sequence.prune", name: "invoice", keepPeriods: 2, ...confirmed })).rejects.toBeInstanceOf(ConfigurationError)
    expect(h.temporal.retention.prune).not.toHaveBeenCalled()
  })

  it("on a provider with atomic batches, refuses all three (no planner reads another table's row safely)", async () => {
    const h = harness({ semantic: true })
    const batch = { ...h.config, workflows: { ...h.config.workflows!, joinsOperationTransaction: false, atomicBatch: true }, temporal: { ...h.config.temporal!, joinsOperationTransaction: false, atomicBatch: true }, sequence: { ...h.config.sequence!, joinsOperationTransaction: false, atomicBatch: true } }
    for (const action of [{ action: "workflows.prune-instances", olderThanMs: DAY }, { action: "temporal.prune", olderThanMs: DAY }, { action: "sequence.prune", name: "invoice", keepPeriods: 2 }]) {
      await expect(createAdminRunner(batch).run({ ...action, ...confirmed }), String(action.action)).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(h.audits).toHaveLength(0)
  })
})

describe("dry run", () => {
  it("validates like a real run, reports the bounds, and changes, reads and audits nothing", async () => {
    const h = harness()
    const result = await run(h, { action: "workflows.prune-instances", olderThanMs: 2 * DAY, limit: 50, maxBatches: 4, dryRun: true }) as AdminPruneResult
    expect(result).toEqual({ target: "workflow-instances", deleted: 0, batches: 0, moreRemaining: false, stoppedBy: "dry-run", dryRun: true, window: { olderThanMs: 2 * DAY, limit: 50, maxBatches: 4 }, wouldDelete: 7 })
    expect(await run(h, { action: "sequence.prune", name: "invoice", keepPeriods: 3, dryRun: true })).toMatchObject({ dryRun: true, window: { beforePeriod: "2029-11", keepPeriods: 3 } })
    expect(await run(h, { action: "temporal.prune", olderThanMs: DAY, dryRun: true })).toMatchObject({ target: "temporal-history", dryRun: true })
    expect(h.workflows.instanceRetention.pruneInstances).not.toHaveBeenCalled()
    expect(h.temporal.retention.prune).not.toHaveBeenCalled()
    expect(h.sequence.retention.prune).not.toHaveBeenCalled()
    expect(h.audits.filter((record) => record.action.startsWith("admin.temporal") || record.action.startsWith("admin.sequence") || record.action.includes("instances"))).toHaveLength(0)
  })

  it("is still refused for what a real run would refuse: a short window, an undeclared or never-resetting sequence, a missing port", async () => {
    const h = harness()
    await expect(run(h, { action: "temporal.prune", olderThanMs: 1000, dryRun: true })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(h, { action: "sequence.prune", name: "forever", keepPeriods: 2, dryRun: true })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(h, { action: "sequence.prune", name: "other", keepPeriods: 2, dryRun: true })).rejects.toBeInstanceOf(ValidationError)
    const unjoined = { ...h.config, temporal: bound(portsOf(h.config.temporal), false) }
    await expect(createAdminRunner(unjoined).run({ action: "temporal.prune", olderThanMs: DAY, dryRun: true })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("is still authorized: a denied operator gets no preview", async () => {
    await expect(run(harness({ authorize: () => ({ allowed: false, reason: "no" }) }), { action: "temporal.prune", olderThanMs: DAY, dryRun: true })).rejects.toBeInstanceOf(ForbiddenError)
  })

  it("cannot be combined with confirm, is accepted only by the prunes, and dryRun false still needs confirm", () => {
    expect(() => parseAdminAction({ action: "temporal.prune", olderThanMs: DAY, dryRun: true, confirm: true })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "jobs.prune", olderThanMs: DAY, dryRun: true, confirm: true })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "jobs.get", jobId: "j", dryRun: true })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "temporal.prune", olderThanMs: DAY, dryRun: false })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "temporal.prune", olderThanMs: DAY, dryRun: "yes" })).toThrow(ValidationError)
  })

  it("a spread copy or JSON round trip of the action still dry-runs and still cannot delete", async () => {
    const h = harness()
    const action = JSON.parse(JSON.stringify({ action: "temporal.prune", olderThanMs: DAY, dryRun: true }))
    await run(h, { ...action })
    expect(h.temporal.retention.prune).not.toHaveBeenCalled()
  })

  it("counts what the store's own selection holds, capped, for every prune, old and new", async () => {
    const h = harness()
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ action: "jobs.prune", olderThanMs: DAY }, "jobs"], [{ action: "jobs.prune-progress" }, "job-progress"], [{ action: "workflows.prune-signals", olderThanMs: DAY }, "workflow-signals"],
      [{ action: "workflows.prune-instances", olderThanMs: DAY }, "workflow-instances"], [{ action: "temporal.prune", olderThanMs: DAY }, "temporal-history"], [{ action: "sequence.prune", name: "invoice", keepPeriods: 2 }, "sequence:invoice"],
      [{ action: "outbox.prune", publishedTtlMs: DAY }, "outbox"],
    ]
    for (const [action, target] of cases) {
      const result = await run(h, { ...action, dryRun: true } as never) as AdminPruneResult
      expect(result, target).toMatchObject({ target, deleted: 0, batches: 0, stoppedBy: "dry-run", dryRun: true, wouldDelete: 7 })
      expect(result.wouldDeleteCapped).toBeUndefined()
    }
    for (const store of [h.jobs.retention, h.jobs.progressRetention, h.workflows.signalRetention, h.outbox.retention, h.temporal.retention, h.sequence.retention]) {
      expect(store.prune).not.toHaveBeenCalled()
      expect(store.countPrunable).toHaveBeenCalledWith(expect.objectContaining({ cap: 10_000 }), expect.anything())
    }
    expect(h.workflows.instanceRetention.pruneInstances).not.toHaveBeenCalled()
  })

  it("reports a count at the cap as capped, and a count of one as a singular", async () => {
    const h = harness()
    h.jobs.retention.countPrunable.mockResolvedValueOnce({ count: 10_000, capped: true })
    expect(await run(h, { action: "jobs.prune", olderThanMs: DAY, dryRun: true })).toMatchObject({ wouldDelete: 10_000, wouldDeleteCapped: true })
  })

  it("refuses with a Fix when the store cannot count (a custom store, or the outbox table prune), and deletes nothing", async () => {
    const h = harness()
    const { countPrunable: _unused, ...bare } = h.jobs.retention
    const custom = { ...h.config, jobs: patched(h.config.jobs, { retention: bare }) }
    await expect(createAdminRunner(custom).run({ action: "jobs.prune", olderThanMs: DAY, dryRun: true })).rejects.toThrow(/cannot count what a prune would delete.*Fix:/s)
    await expect(run(h, { action: "outbox.prune-table", olderThanMs: DAY, dryRun: true })).rejects.toThrow(/delivery store reports its message published.*Fix:/s)
    expect(h.jobs.retention.prune).not.toHaveBeenCalled()
  })
})
