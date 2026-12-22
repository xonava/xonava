import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ConflictError, ForbiddenError, ValidationError } from "../../domain"
import type { WorkflowInstance } from "../../workflow/types"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import { defineWorkflow } from "../../workflow/workflowDefinition"
import { isIssuedWorkflowMigrationPlan } from "../../workflow/workflowMigration"
import { createWorkflowRegistry } from "../../workflow/workflowRegistry"
import { retryWorkflowCompensation } from "../../workflow/workflowStateMachine"
import { insertCommand, updateCommand, deleteCommand, type AtomicBatchCommand } from "../../persistence"
import { createAuthorizedExecutionPlan } from "../../security"
import { MAX_BATCH_ATTEMPTS, atomicBatchAdminPorts, createAdminRunner, defineOperationsConfig, type AdminBatchPlan, type AdminJobBatchPlans, type AdminOutboxBatchPlans, type AdminWorkflowBatchPlans, type OperationsConfig } from ".."
import { createSemanticTestProvider } from "../../operation/__tests__/semanticBatchTestProvider"
import { delivery, harness as baseHarness, job, T0, transactionProvider, workflow } from "./adminFixtures"
import { createOperationContext } from "../../operation/operationContext"
import type { OutboxDeliveryRecord } from "../../events/durability/outboxStore"
import type { PersistenceProvider } from "../../persistence"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const harness = (options?: Parameters<typeof baseHarness>[0]): any => baseHarness(options)

const JOBS = { name: "jobs", primaryKey: "id", fields: ["id", "status"] }
const WORKFLOWS = { name: "workflows", primaryKey: "id", versionField: "revision", fields: ["id", "status", "revision"] }
const RECORDS = { name: "records", primaryKey: "recordKey", versionField: "revision", fields: ["recordKey", "record", "revision"] }
const done = <T>(result: T, ...commands: AtomicBatchCommand[]): AdminBatchPlan<T> => ({ commands, result })
const authorizing = (writableFields: string[]): OperationsConfig["authorize"] => ({ action, operation }) => (action.action.endsWith(".get") ? { allowed: true } : {
  allowed: true,
  plan: createAuthorizedExecutionPlan({
    identity: operation.request!.identity, scope: operation.request!.scope, action: "admin", operationKind: "mutation", readableFields: new Set(["applied", "reason", "status", "fromVersion", "toVersion", "target", "deleted", "batches", "moreRemaining", "stoppedBy"]), writableFields: new Set(writableFields),
    obligations: [], dynamicFacts: [], policy: { key: "test", version: 1, digest: "test" },
  }),
})

const requeueCommand = (id: string) => updateCommand({ entity: JOBS, id, values: { status: "pending" } })

interface Planned {
  readonly provider: ReturnType<typeof createSemanticTestProvider>
  readonly config: OperationsConfig
  readonly audits: unknown[]
  readonly jobPlans: { [K in keyof AdminJobBatchPlans]: ReturnType<typeof vi.fn> }
  readonly workflowPlans: { reopenCompensation: ReturnType<typeof vi.fn>; migrateVersion: ReturnType<typeof vi.fn> }
  readonly outboxPlans: { [K in keyof AdminOutboxBatchPlans]: ReturnType<typeof vi.fn> }
  readonly base: ReturnType<typeof baseHarness>
}

/** In-memory ports whose changes are planned as semantic commands, on a provider without interactive transactions. */
function planned(options: { provider?: PersistenceProvider; authorize?: OperationsConfig["authorize"]; jobSeed?: ReturnType<typeof job>[]; workflowSeed?: WorkflowInstance[]; outboxSeed?: OutboxDeliveryRecord[] } = {}): Planned {
  const h = baseHarness({ jobSeed: options.jobSeed ?? [], workflowSeed: options.workflowSeed ?? [], outboxSeed: options.outboxSeed ?? [] })
  const provider = createSemanticTestProvider({ jobs: [{ id: "j1", status: "dead_letter" }], workflows: [{ id: "w1", status: "compensation_failed", revision: 1 }], records: [{ recordKey: "k1", record: "{}", revision: 3 }] })
  const audits: unknown[] = []
  const environment = createOperationContext({
    persistence: (options.provider ?? provider) as PersistenceProvider, runtimeCapabilities: { deferredExecution: false, cache: false },
    clock: { now: () => T0 }, idGenerator: (() => { let n = 0; return () => `id-${++n}` })(),
    auditSinkFactory: { create: () => ({ write: async (record: unknown) => { audits.push(record) } }) },
  } as never)
  const jobPlans = {
    requeue: vi.fn(async ({ job: found }: { job: { id: string; status: string } }) => (found.status === "failed" || found.status === "dead_letter" ? done({ applied: true as const }, requeueCommand(found.id)) : done({ applied: false as const, reason: "INVALID_STATE" as const }))),
    cancel: vi.fn(async ({ job: found }: { job: { id: string } }) => done({ applied: true as const }, requeueCommand(found.id), insertCommand({ entity: JOBS, values: { id: "history", status: "cancelled" } }))),
    prune: vi.fn(async ({ limit }: { limit: number }) => done({ deleted: Math.min(limit, 2), drained: limit > 4 }, deleteCommand({ entity: JOBS, id: "j1" }))),
    countPrunable: vi.fn(async ({ cap }: { cap: number }) => ({ count: Math.min(3, cap), capped: cap <= 3 })),
  }
  const workflowPlans = {
    reopenCompensation: vi.fn(async ({ instance }: { instance: WorkflowInstance }) => {
      try { retryWorkflowCompensation(instance, T0) } catch { return done(false) }
      return done(true, updateCommand({ entity: WORKFLOWS, id: instance.id, expectedVersion: instance.revision, values: { status: "compensating" } }))
    }),
    migrateVersion: vi.fn(async ({ instance, plan }: { instance: WorkflowInstance; plan: { toVersion: number } }) => done(true, updateCommand({ entity: WORKFLOWS, id: instance.id, expectedVersion: instance.revision, values: { status: `v${plan.toVersion}` } }))),
  }
  const outboxPlans = {
    requeue: vi.fn(async ({ key }: { key: { messageId: string } }) => (key.messageId === "gone" ? done(false) : done(true, updateCommand({ entity: RECORDS, id: "k1", expectedVersion: 3, values: { record: "{}" } })))),
    prune: vi.fn(async ({ limit }: { limit: number }) => done({ deleted: limit, drained: false }, deleteCommand({ entity: RECORDS, id: "k1", expectedVersion: 3 }))),
    countPrunable: vi.fn(async ({ cap }: { cap: number }) => ({ count: Math.min(5, cap), capped: cap <= 5 })),
  }
  const config = defineOperationsConfig({
    environment, operator: h.config.operator, authorize: options.authorize ?? authorizing(["id", "status", "record"]),
    jobs: atomicBatchAdminPorts({ store: h.jobs.store, admin: h.jobs.admin, retention: h.jobs.retention, progressRetention: h.jobs.progressRetention, batch: jobPlans as unknown as AdminJobBatchPlans }),
    workflows: atomicBatchAdminPorts({ store: h.workflows.store, admin: h.workflows.admin, signalRetention: h.workflows.signalRetention, batch: workflowPlans as unknown as AdminWorkflowBatchPlans, registry: migrationRegistry }),
    outbox: atomicBatchAdminPorts({ store: h.outbox.store, admin: h.outbox.admin, retention: h.outbox.retention, tableRetention: h.outbox.tableRetention, batch: outboxPlans as unknown as AdminOutboxBatchPlans }),
  })
  return { provider, config, audits, jobPlans, workflowPlans, outboxPlans, base: h }
}

const migrationRegistry = (() => {
  const registry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => value }])
  for (const version of [1, 2]) registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
  return registry
})()

const run = (p: Planned, action: Record<string, unknown>) => createAdminRunner(p.config).run(action)
const writes = (p: Planned) => p.provider.received.map((batch) => batch.map((command) => command.kind))

describe("atomicBatchAdminPorts", () => {
  it("is a binding that does not join the transaction and plans its changes", () => {
    const binding = atomicBatchAdminPorts({ a: 1 })
    expect(binding).toMatchObject({ joinsOperationTransaction: false, atomicBatch: true })
    expect(binding.bind(undefined as never)).toEqual({ a: 1 })
  })

  it("is refused by the config when it also claims to join the transaction, or declares a non-boolean flag", () => {
    const p = planned()
    const bad = (jobs: unknown) => () => defineOperationsConfig({ ...p.config, jobs } as never)
    expect(bad({ joinsOperationTransaction: true, atomicBatch: true, bind: () => ({}) })).toThrow("cannot both join the operation's transaction and plan atomic batches")
    expect(bad({ joinsOperationTransaction: false, atomicBatch: "yes", bind: () => ({}) })).toThrow("jobs.atomicBatch must be a boolean")
  })

  it("validates the planners of the ports it binds", () => {
    const p = planned()
    const ports = p.config.jobs!.bind(undefined as never) as { batch: unknown }
    const config = { ...p.config, jobs: atomicBatchAdminPorts({ ...ports, batch: { requeue: () => undefined } }) } as unknown as OperationsConfig
    return expect(createAdminRunner(config).run({ action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("jobs.batch.cancel must be a function")
  })
})

describe("a change on ports that plan atomic batches", () => {
  it("commits the planned commands with the audit record in one semantic batch, and reports the plan's result", async () => {
    const p = planned({ jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).resolves.toEqual({ applied: true })
    expect(writes(p)).toEqual([["update", "audit"]])
    expect(p.jobPlans.requeue).toHaveBeenCalledTimes(1)
    expect(p.base.jobs.admin.requeue).not.toHaveBeenCalled()
    const audit = p.provider.received[0]![1] as Extract<AtomicBatchCommand, { kind: "audit" }>
    expect(audit.record).toMatchObject({ action: "admin.jobs.retry", resourceType: "job", resourceId: "j1", newValue: { applied: true } })
    // The planner gets the job the action read, the requester and the operation's clock.
    expect(p.jobPlans.requeue.mock.calls[0]![0]).toMatchObject({ job: { id: "j1", status: "dead_letter" }, requester: { scope: "platform" }, now: T0 })
  })

  it("audits a change that does not apply, with nothing else in the batch", async () => {
    const p = planned({ jobSeed: [job("j2", { status: "pending" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j2", confirm: true })).resolves.toEqual({ applied: false, reason: "INVALID_STATE", status: "pending" })
    expect(writes(p)).toEqual([["audit"]])
  })

  it("plans a job cancellation, a workflow reopening and an outbox requeue the same way", async () => {
    const p = planned({ jobSeed: [job("j1", { status: "pending" })], workflowSeed: [workflow("w1", { status: "compensation_failed", compensationStack: ["undo"] as never })], outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" })] })
    await expect(run(p, { action: "jobs.cancel", jobId: "j1", confirm: true, reason: "why" })).resolves.toEqual({ applied: true })
    expect(p.jobPlans.cancel.mock.calls[0]![0]).toMatchObject({ job: { id: "j1" }, reason: "why", now: T0 })
    await expect(run(p, { action: "workflows.retry", instanceId: "w1", confirm: true })).resolves.toEqual({ applied: true })
    expect(p.workflowPlans.reopenCompensation.mock.calls[0]![0]).toMatchObject({ instance: { id: "w1" }, now: T0 })
    const scopeId = (p.base.outbox.records.values().next().value as OutboxDeliveryRecord).scopeId
    await expect(run(p, { action: "outbox.retry", messageId: "m1", scopeId, confirm: true })).resolves.toEqual({ applied: true })
    expect(writes(p)).toEqual([["update", "insert", "audit"], ["update", "audit"], ["update", "audit"]])
  })

  it("plans a workflow migration as one compare-and-set command with the audit record, from a core-issued plan", async () => {
    const p = planned({ workflowSeed: [workflow("w1", { authority: testAuthority({ kind: "tenant", tenantId: "t1" }) })] })
    await expect(run(p, { action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true })).resolves.toEqual({ applied: true, fromVersion: 1, toVersion: 2 })
    const args = p.workflowPlans.migrateVersion.mock.calls[0]![0]
    expect(args).toMatchObject({ instance: { id: "w1", revision: 1 }, plan: { instanceId: "w1", fromVersion: 1, toVersion: 2, expectedRevision: 1 }, now: T0 })
    expect(isIssuedWorkflowMigrationPlan(args.plan)).toBe(true)
    expect(writes(p)).toEqual([["update", "audit"]])
  })

  it("refuses a migration on ports without a migration planner, before any write", async () => {
    const p = planned({ workflowSeed: [workflow("w1", { authority: testAuthority({ kind: "tenant", tenantId: "t1" }) })] })
    delete (p.workflowPlans as { migrateVersion?: unknown }).migrateVersion
    await expect(run(p, { action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true })).rejects.toBeInstanceOf(ConfigurationError)
    expect(writes(p)).toEqual([])
  })

  it("reports an outbox requeue the planner declined as not applied, with the status that was read", async () => {
    const p = planned({ outboxSeed: [delivery("gone", { kind: "platform", platformKey: "default" }, { state: "pending" })] })
    const scopeId = (p.base.outbox.records.values().next().value as OutboxDeliveryRecord).scopeId
    await expect(run(p, { action: "outbox.retry", messageId: "gone", scopeId, confirm: true })).resolves.toEqual({ applied: false, reason: "INVALID_STATE", status: "pending" })
    expect(writes(p)).toEqual([["audit"]])
  })

  it("plans a prune with the validated window and the operation's clock, and reports one batch", async () => {
    const p = planned()
    await expect(run(p, { action: "jobs.prune", olderThanMs: 7 * 86_400_000, limit: 5, confirm: true })).resolves.toEqual({ target: "jobs", deleted: 2, batches: 1, moreRemaining: false, stoppedBy: "drained" })
    expect(p.jobPlans.prune.mock.calls[0]![0]).toMatchObject({ completedTtlMs: 7 * 86_400_000, limit: 5, now: T0 })
    await expect(run(planned(), { action: "jobs.prune", olderThanMs: 7 * 86_400_000, limit: 3, confirm: true })).resolves.toMatchObject({ deleted: 2, moreRemaining: true, stoppedBy: "batches" })
    await expect(run(p, { action: "outbox.prune", publishedTtlMs: 86_400_000, limit: 4, confirm: true })).resolves.toEqual({ target: "outbox", deleted: 4, batches: 1, moreRemaining: true, stoppedBy: "batches" })
    expect(p.outboxPlans.prune.mock.calls[0]![0]).toMatchObject({ publishedTtlMs: 86_400_000, limit: 4, now: T0 })
    expect(writes(p).map((kinds) => kinds[kinds.length - 1])).toEqual(["audit", "audit"])
  })

  it("dry-runs a planned prune as a count: the planner counts, plans no batch, and nothing is written, not even an audit record", async () => {
    const p = planned({ authorize: () => ({ allowed: true }) })
    await expect(run(p, { action: "jobs.prune", olderThanMs: 7 * 86_400_000, limit: 5, dryRun: true })).resolves.toMatchObject({ target: "jobs", deleted: 0, dryRun: true, stoppedBy: "dry-run", wouldDelete: 3 })
    await expect(run(p, { action: "outbox.prune", publishedTtlMs: 86_400_000, dryRun: true })).resolves.toMatchObject({ target: "outbox", dryRun: true, wouldDelete: 5 })
    expect(p.jobPlans.countPrunable!.mock.calls[0]![0]).toMatchObject({ completedTtlMs: 7 * 86_400_000, cap: 10_000, now: T0 })
    expect(p.jobPlans.prune).not.toHaveBeenCalled()
    expect(p.outboxPlans.prune).not.toHaveBeenCalled()
    expect(writes(p)).toEqual([])
  })

  it("refuses a planned dry run whose planner cannot count, with a Fix, and the prunes D1 cannot plan stay refused", async () => {
    const p = planned({ authorize: () => ({ allowed: true }) })
    delete (p.jobPlans as { countPrunable?: unknown }).countPrunable
    await expect(run(p, { action: "jobs.prune", olderThanMs: 7 * 86_400_000, dryRun: true })).rejects.toThrow(/cannot count what a prune would delete.*Fix:/s)
    await expect(run(planned({ authorize: () => ({ allowed: true }) }), { action: "workflows.prune-signals", olderThanMs: 86_400_000, dryRun: true })).rejects.toBeInstanceOf(ConfigurationError)
    expect(writes(p)).toEqual([])
  })

  it("runs a prune as one atomic batch whatever --max-batches says, and reports that more remains", async () => {
    const p = planned()
    await expect(run(p, { action: "outbox.prune", publishedTtlMs: 86_400_000, limit: 4, maxBatches: 5, confirm: true })).resolves.toEqual({ target: "outbox", deleted: 4, batches: 1, moreRemaining: true, stoppedBy: "batches" })
    expect(p.outboxPlans.prune).toHaveBeenCalledTimes(1)
    expect(writes(p)).toHaveLength(1)
  })

  it("rejects a prune window the retention ports would reject, before anything is planned", async () => {
    const p = planned()
    await expect(run(p, { action: "jobs.prune", olderThanMs: 1, confirm: true })).rejects.toBeInstanceOf(ValidationError)
    await expect(run(p, { action: "outbox.prune", publishedTtlMs: 1, limit: 1, confirm: true })).resolves.toBeDefined()
    expect(p.jobPlans.prune).not.toHaveBeenCalled()
  })

  it("refuses an action that has no planner, naming it, before any port is touched", async () => {
    const p = planned()
    for (const action of [
      { action: "workflows.cancel", instanceId: "w1", confirm: true }, { action: "jobs.prune-progress", confirm: true },
      { action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true }, { action: "outbox.prune-table", olderThanMs: 86_400_000, confirm: true },
    ]) await expect(run(p, action)).rejects.toThrow(`plan no atomic batch for ${action.action}, so it could not commit atomically with its audit record; it is refused`)
    expect(p.provider.received).toEqual([])
    expect(p.base.workflows.store.cancel).not.toHaveBeenCalled()
    // A binding without the planner for an action it does cover is refused the same way.
    const ports = p.config.jobs!.bind(undefined as never) as unknown as Record<string, unknown>
    const without = { ...p.config, jobs: atomicBatchAdminPorts({ ...ports, batch: undefined } as never) } as unknown as OperationsConfig
    await expect(createAdminRunner(without).run({ action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("plan no atomic batch for jobs.retry")
  })

  it("still serves reads through the same ports", async () => {
    const p = planned({ jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.get", jobId: "j1" })).resolves.toMatchObject({ id: "j1" })
    expect(p.provider.received).toEqual([])
  })

  it("refuses the change on a provider that has interactive transactions: the stores are not on that transaction", async () => {
    const p = planned({ provider: transactionProvider(), jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("The job ports of this operations config do not join the operation's transaction, so jobs.retry could not commit atomically with its audit record; it is refused")
    expect(p.jobPlans.requeue).not.toHaveBeenCalled()
    expect(p.base.jobs.admin.requeue).not.toHaveBeenCalled()
  })

  it("refuses the change on a provider with neither transactions nor semantic batches", async () => {
    const bare = { dialect: "test", capabilities: { interactiveTransactions: false, atomicBatch: false }, repository: () => undefined } as unknown as PersistenceProvider
    const p = planned({ provider: bare, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow(ConfigurationError)
    expect(p.jobPlans.requeue).not.toHaveBeenCalled()
  })
})

describe("the authorization plan constrains the planned commands", () => {
  it("commits when every field the commands write is writable", async () => {
    const p = planned({ authorize: authorizing(["status"]), jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).resolves.toEqual({ applied: true })
    expect(p.provider.received).toHaveLength(1)
  })

  it("refuses, with nothing written, when a command writes a field the plan does not list, or the plan is forged", async () => {
    const p = planned({ authorize: authorizing(["id"]), jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ForbiddenError)
    expect(p.provider.received).toEqual([])
    const forged = planned({ authorize: ({ operation }) => ({ allowed: true, plan: { ...createAuthorizedExecutionPlan({ identity: operation.request!.identity, scope: operation.request!.scope, action: "x", operationKind: "mutation", readableFields: new Set(), writableFields: new Set(["status"]), obligations: [], dynamicFacts: [], policy: { key: "t", version: 1, digest: "t" } }) } }), jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(forged, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow()
    expect(forged.provider.received).toEqual([])
  })

  it("never plans a denied action", async () => {
    const p = planned({ authorize: () => ({ allowed: false, reason: "policy" }) as never, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(p.jobPlans.requeue).not.toHaveBeenCalled()
  })
})

describe("a planned change whose rows moved before the batch committed", () => {
  /** A provider whose first `misses` batches abort whole, as D1's guard does when a conditional write matches no row. */
  function missing(misses: number, reason: string | null = "mutation-assertion") {
    const provider = createSemanticTestProvider({ jobs: [{ id: "j1", status: "dead_letter" }] })
    const execute = provider.executeSemanticAtomicBatch.bind(provider)
    let remaining = misses
    provider.executeSemanticAtomicBatch = async (items, io) => {
      if (remaining-- > 0) throw new ConflictError("a conditional write matched no row", reason === null ? undefined : { dialect: "d1", reason })
      return execute(items, io)
    }
    return provider
  }

  it("plans the action again from the rows' new state, and commits what the second plan says", async () => {
    const provider = missing(1)
    const p = planned({ provider: provider as never, jobSeed: [job("j1", { status: "dead_letter" })] })
    // The first plan sees a retryable job and loses the race; the second sees what the competitor left.
    p.jobPlans.requeue.mockImplementationOnce(async () => done({ applied: true as const }, requeueCommand("j1"))).mockImplementationOnce(async () => done({ applied: false as const, reason: "INVALID_STATE" as const }))
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).resolves.toEqual({ applied: false, reason: "INVALID_STATE", status: "dead_letter" })
    expect(p.jobPlans.requeue).toHaveBeenCalledTimes(2)
    expect(provider.received).toHaveLength(1)
    expect(provider.received[0]!.map((command) => command.kind)).toEqual(["audit"])
  })

  it("accepts the reason a transactional dialect reports for a missed write as well", async () => {
    const p = planned({ provider: missing(1, "semantic-batch-miss") as never, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).resolves.toEqual({ applied: true })
    expect(p.jobPlans.requeue).toHaveBeenCalledTimes(2)
  })

  it("reports the conflict once the attempts are used up, having written nothing", async () => {
    const provider = missing(100)
    const p = planned({ provider: provider as never, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ConflictError)
    expect(p.jobPlans.requeue).toHaveBeenCalledTimes(MAX_BATCH_ATTEMPTS)
    expect(provider.tables.jobs).toEqual([{ id: "j1", status: "dead_letter" }])
  })

  it("does not plan again for a conflict that is not a missed conditional write", async () => {
    for (const reason of [null, "idempotency-fence"]) {
      const p = planned({ provider: missing(100, reason) as never, jobSeed: [job("j1", { status: "dead_letter" })] })
      await expect(run(p, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ConflictError)
      expect(p.jobPlans.requeue).toHaveBeenCalledTimes(1)
    }
    const other = planned({ provider: (() => { const provider = createSemanticTestProvider(); provider.executeSemanticAtomicBatch = async () => { throw new Error("disk full") }; return provider })() as never, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(other, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("disk full")
    expect(other.jobPlans.requeue).toHaveBeenCalledTimes(1)
  })

  it("never plans a read or a transactional change again", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "dead_letter" })] })
    h.jobs.admin.requeue.mockRejectedValue(new ConflictError("x", { reason: "mutation-assertion" }))
    await expect(createAdminRunner(h.config).run({ action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ConflictError)
    expect(h.jobs.admin.requeue).toHaveBeenCalledTimes(1)
  })
})
