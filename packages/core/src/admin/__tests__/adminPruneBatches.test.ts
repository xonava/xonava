import { describe, expect, it } from "vitest"
import { CancelledError } from "../../domain"
import { createOperationContext } from "../../operation/operationContext"
import type { PersistenceProvider } from "../../persistence"
import type { AuditRecord } from "../../events/durability/audit"
import { DESTRUCTIVE_ADMIN_ACTIONS, createAdminRunner, defineOperationsConfig, parseAdminAction, type AdminPruneResult } from ".."
import { PRUNE_ADMIN_ACTIONS } from "../pruneBatches"
import { allowAll, harness, job, patched, requestFor, T0, transactionProvider } from "./adminFixtures"

const DAY = 86_400_000
const confirm = { confirm: true } as const

/** A prune whose port reports the deleted counts it is scripted with, in an environment whose audit sink and clock the test controls. */
function pruning(options: { counts: number[]; failAuditAt?: number; clock?: () => Date; transactions?: string[]; afterCommit?: () => void }) {
  const base = harness({ auditSink: false })
  const audits: AuditRecord[] = []
  const batches: number[] = []
  const counts = [...options.counts]
  const persistence = options.transactions === undefined && options.afterCommit === undefined ? transactionProvider() : (() => {
    const inner = transactionProvider()
    const tracked: PersistenceProvider = { ...inner, runInTransaction: async (work: never) => { options.transactions?.push("begin"); try { const out = await (inner as never as { runInTransaction(w: unknown): Promise<unknown> }).runInTransaction(work); options.transactions?.push("commit"); options.afterCommit?.(); return out } catch (error) { options.transactions?.push("rollback"); throw error } } } as never
    return tracked as never
  })()
  const environment = createOperationContext({
    persistence: persistence as PersistenceProvider, runtimeCapabilities: { deferredExecution: false, cache: false },
    clock: { now: options.clock ?? (() => T0) }, idGenerator: (() => { let n = 0; return () => `id-${++n}` })(),
    auditSinkFactory: { create: () => ({ write: async (record: AuditRecord) => { if (options.failAuditAt === audits.length + 1) { audits.push({ ...record, action: "FAILED" }); throw new Error("injected audit failure") } audits.push(record) } }) },
  })
  const retention = { prune: async () => { batches.push(1); return { deleted: counts.shift() ?? 0 } } }
  const config = defineOperationsConfig({
    ...base.config, environment, operator: (request) => requestFor(request),
    jobs: patched(base.config.jobs, { retention: retention as never }),
  })
  return { runner: createAdminRunner(config), audits, batches, config }
}

describe("a prune runs one batch per operation", () => {
  it("gives each batch its own transaction and audit record, and sums the batches", async () => {
    const transactions: string[] = []
    const p = pruning({ counts: [2, 2, 1], transactions })
    const result = await p.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm }) as AdminPruneResult
    expect(result).toEqual({ target: "jobs", deleted: 5, batches: 3, moreRemaining: false, stoppedBy: "drained" })
    expect(p.batches).toHaveLength(3)
    expect(transactions).toEqual(["begin", "commit", "begin", "commit", "begin", "commit"])
    expect(p.audits.map((record) => record.action)).toEqual(["admin.jobs.prune", "admin.jobs.prune", "admin.jobs.prune"])
    expect(p.audits.map((record) => (record.newValue as unknown as AdminPruneResult).deleted)).toEqual([2, 2, 1])
    for (const record of p.audits) expect(record.oldValue).toMatchObject({ olderThanMs: DAY, limit: 2, maxBatches: 1 })
  })

  it("stops at maxBatches with more remaining, and defaults to ten batches", async () => {
    const bounded = pruning({ counts: Array(20).fill(2) })
    expect(await bounded.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, maxBatches: 3, ...confirm })).toEqual({ target: "jobs", deleted: 6, batches: 3, moreRemaining: true, stoppedBy: "batches" })
    expect(bounded.audits).toHaveLength(3)
    const dflt = pruning({ counts: Array(20).fill(2) })
    expect(await dflt.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm })).toMatchObject({ batches: 10, deleted: 20, stoppedBy: "batches", moreRemaining: true })
    expect(dflt.audits).toHaveLength(10)
  })

  it("runs a prune that deletes nothing once, and audits it once", async () => {
    const p = pruning({ counts: [0] })
    expect(await p.runner.run({ action: "jobs.prune", olderThanMs: DAY, ...confirm })).toEqual({ target: "jobs", deleted: 0, batches: 1, moreRemaining: false, stoppedBy: "drained" })
    expect(p.audits).toHaveLength(1)
  })

  it("keeps the batches it committed when a later audit write fails, and reports where it stopped", async () => {
    const transactions: string[] = []
    const p = pruning({ counts: [2, 2, 2], failAuditAt: 2, transactions })
    const result = await p.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm }) as AdminPruneResult
    expect(result).toMatchObject({ target: "jobs", deleted: 2, batches: 1, moreRemaining: false, stoppedBy: "error", error: expect.stringMatching(/injected audit failure|Persistence operation failed/) })
    expect(transactions).toEqual(["begin", "commit", "begin", "rollback"])
    expect(p.batches).toHaveLength(2)
  })

  it("throws, having deleted nothing, when the first batch's audit write fails", async () => {
    const p = pruning({ counts: [2, 2], failAuditAt: 1 })
    await expect(p.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm })).rejects.toThrow(/injected audit failure|Persistence operation failed/)
    expect(p.batches).toHaveLength(1)
  })

  it("stops between batches when cancelled after a commit, reporting the committed batches", async () => {
    const controller = new AbortController()
    const p = pruning({ counts: [2, 2, 2], afterCommit: () => controller.abort() })
    const result = await p.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm }, { signal: controller.signal }) as AdminPruneResult
    expect(result).toEqual({ target: "jobs", deleted: 2, batches: 1, moreRemaining: true, stoppedBy: "aborted" })
    expect(p.batches).toHaveLength(1)
    expect(p.audits).toHaveLength(1)
  })

  it("reports a batch cancelled in flight as aborted, keeping the batches before it", async () => {
    const controller = new AbortController()
    const p = pruning({ counts: [2, 2, 2] })
    const original = p.config.jobs!
    const cancelling = defineOperationsConfig({ ...p.config, jobs: patched(original, { retention: { prune: async () => { p.batches.push(1); if (p.batches.length === 2) controller.abort(); return { deleted: 2 } } } as never }) })
    const result = await createAdminRunner(cancelling).run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm }, { signal: controller.signal }) as AdminPruneResult
    expect(result).toMatchObject({ deleted: 2, batches: 1, stoppedBy: "aborted", moreRemaining: true })
    expect(p.batches).toHaveLength(2)
  })

  it("rejects a prune cancelled before its first batch without running one", async () => {
    const controller = new AbortController()
    controller.abort()
    const p = pruning({ counts: [2] })
    await expect(p.runner.run({ action: "jobs.prune", olderThanMs: DAY, ...confirm }, { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError)
    expect(p.batches).toEqual([])
  })

  it("stops between batches exactly at the deadline, and not a millisecond before", async () => {
    for (const [advance, stoppedBy] of [[1000, "time"], [999, "batches"]] as const) {
      let now = T0.getTime()
      const p = pruning({ counts: [2, 2], clock: () => new Date(now), afterCommit: () => { now += advance } })
      const result = await p.runner.run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, maxBatches: 2, ...confirm }, { timeoutMs: 1000 }) as AdminPruneResult
      expect(result.stoppedBy, `advance ${advance}`).toBe(stoppedBy)
      expect(result).toMatchObject({ moreRemaining: true, deleted: advance === 1000 ? 2 : 4, batches: advance === 1000 ? 1 : 2 })
    }
  })

  it("adds up what an outbox table prune left undelivered", async () => {
    const base = harness()
    const answers = [{ deleted: 2, undelivered: 4 }, { deleted: 1, undelivered: 1 }]
    const config = defineOperationsConfig({ ...base.config, outbox: patched(base.config.outbox, { tableRetention: { prune: async () => answers.shift() } as never }) })
    expect(await createAdminRunner(config).run({ action: "outbox.prune-table", olderThanMs: 5000, limit: 2, ...confirm })).toEqual({ target: "outbox-table", deleted: 3, batches: 2, undelivered: 5, moreRemaining: false, stoppedBy: "drained" })
    expect(base.audits).toHaveLength(2)
  })

  it("does not run a later batch for an operator the authorizer now denies", async () => {
    const base = harness()
    let calls = 0
    const config = defineOperationsConfig({
      ...base.config,
      authorize: (args) => (++calls > 1 ? { allowed: false } : allowAll(args)),
      jobs: patched(base.config.jobs, { retention: { prune: async () => ({ deleted: 2 }) } as never }),
    })
    const result = await createAdminRunner(config).run({ action: "jobs.prune", olderThanMs: DAY, limit: 2, ...confirm }) as AdminPruneResult
    expect(result).toMatchObject({ deleted: 2, batches: 1, stoppedBy: "error" })
    expect(result.error).toMatch(/\S/)
    expect(base.audits).toHaveLength(1)
  })
})

describe("which actions prune", () => {
  const required: Record<string, unknown>[] = [{}, { olderThanMs: DAY }, { publishedTtlMs: DAY }, { jobId: "j" }, { instanceId: "i" }, { instanceId: "i", toVersion: 2 }, { messageId: "m", scopeId: "s" }, { name: "invoice", keepPeriods: 2 }]
  const accepts = (name: string, extra: Record<string, unknown>) => required.some((fields) => { try { parseAdminAction({ action: name, ...fields, ...extra, ...confirm }); return true } catch { return false } })

  it("is exactly the actions that accept maxBatches", () => {
    const accepting = DESTRUCTIVE_ADMIN_ACTIONS.filter((name) => accepts(name, { maxBatches: 1 }))
    expect(accepting.length).toBeGreaterThan(0)
    expect([...PRUNE_ADMIN_ACTIONS].sort()).toEqual([...accepting].sort())
    expect(PRUNE_ADMIN_ACTIONS.size).toBe(8)
    for (const name of DESTRUCTIVE_ADMIN_ACTIONS) expect(accepts(name, {})).toBe(true)
  })

  it("leaves every other change one operation with one audit record, input untouched", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "dead_letter" })] })
    await createAdminRunner(h.config).run({ action: "jobs.retry", jobId: "j1", ...confirm })
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0]!.oldValue).toEqual({ jobId: "j1" })
  })
})
