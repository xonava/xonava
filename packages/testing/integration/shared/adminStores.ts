import { expect, it } from "vitest"
import type { ExecutionScope } from "@xonava/core/domain"
import { createAdminRunner, defineOperationsConfig, type AdminJobPorts, type AdminOutboxPorts, type AdminPortsBinding, type AdminRunner, type AdminSequencePorts, type AdminTemporalPorts, type AdminWorkflowPorts, type OperationsConfig } from "@xonava/core/admin"
import { outboxClaimFence, requeueOutboxDelivery, type OutboxAdminPort, type OutboxRetentionPort, type OutboxStore } from "@xonava/core/events"
import type { JobAdminPort, JobRetentionPort, JobStore, StoredJob } from "@xonava/core/execution"
import { createOperationContext } from "@xonava/core/operation"
import { createWorkflowFailure, failCompensation, retryWorkflowCompensation, type WorkflowAdminPort, type WorkflowInstance, type WorkflowStore } from "@xonava/core/workflow"
import { allowAll, requestFor, transactionProvider } from "../../../core/src/admin/__tests__/adminFixtures.js"
import { executionScopeOf, requesterOf } from "./jobStoreDifferentialModel.js"
import { outboxRecordFor, OUTBOX_KEYS } from "./deliveryStoreDifferentialModel.js"
import { workflowFence } from "../../src/fence-fixtures"

/**
 * The operator CLI's actions against the real stores: every action runs through `createAdminRunner`, so the application's
 * authorization, the stores' own ports (fencing, scope isolation, compare-and-set) and the audit record are all exercised. Only
 * the persistence provider and the audit sink of the operation environment are in memory; neither is the subject here.
 */
export interface AdminHarness {
  /** The result is untyped on purpose: each scenario reads the fields of the action it ran. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly run: (action: Record<string, unknown>) => Promise<any>
  readonly audits: { readonly action: string }[]
}

/**
 * The real persistence provider and audit sink of a dialect. Without one (D1, whose ports never join a transaction), the
 * operation environment is in memory: neither is the subject there.
 */
export interface AdminEnvironmentDriver {
  readonly persistence: unknown
  readonly auditSinkFactory: { create(persistence: never): { write(record: never): Promise<void> } }
  /** Number of audit rows the database holds for `action`. */
  auditRows(action: string): Promise<number>
  /**
   * Makes the database refuse the next audit insert while armed. A batch writes its audit record itself (the harness's sink is never
   * called), so a dialect that commits through a batch fails the write inside the database. Without it the harness's sink fails.
   */
  setAuditFault?(armed: boolean): Promise<void>
  /** The application's authorizer for the dialect, when the allow-all default does not fit (D1 constrains a batch's commands by the plan's writable fields). */
  readonly authorize?: OperationsConfig["authorize"]
}

/** A binding whose changes can commit with their audit record: through the operation's transaction, or as a planned atomic batch. */
const commitsWithAudit = (binding: AdminPortsBinding<unknown>): boolean => binding.joinsOperationTransaction || binding.atomicBatch === true
async function auditSeen(harness: AdminHarness, env: AdminEnvironmentDriver | undefined, action: string): Promise<boolean> {
  return harness.audits.some((record) => record.action === action) || (env !== undefined && await env.auditRows(action) > 0)
}
/** Audit records of a transaction are written through the harness's sink; those of a batch by the database, and counted there. */
async function auditedAction(harness: AdminHarness, env: AdminEnvironmentDriver | undefined, action: string, run: () => Promise<unknown>): Promise<boolean> {
  const rows = env === undefined ? 0 : await env.auditRows(action)
  const sinkRows = harness.audits.filter((record) => record.action === action).length
  await run()
  const after = env === undefined ? 0 : await env.auditRows(action)
  return harness.audits.filter((record) => record.action === action).length - sinkRows === 1 || after - rows === 1
}

/** Set to make an audit write fail after the action has written to its store, inside the same transaction. `passes` audit writes succeed first (a prune writes one record per batch). */
export const auditFault = { armed: false, hits: 0, passes: 0 }

let harnessIds = 0

export function adminHarness(ports: Pick<OperationsConfig, "jobs" | "workflows" | "outbox" | "temporal" | "sequence">, options: { scope?: ExecutionScope; authorize?: OperationsConfig["authorize"]; env?: AdminEnvironmentDriver } = {}): AdminHarness {
  const audits: { action: string }[] = []
  const real = options.env?.auditSinkFactory
  const environment = createOperationContext({
    persistence: (options.env?.persistence ?? transactionProvider()) as never, runtimeCapabilities: { deferredExecution: false, cache: false },
    clock: { now: () => new Date() }, idGenerator: () => `admin-${++harnessIds}`,
    auditSinkFactory: {
      create: (persistence: never) => {
        const sink = real?.create(persistence)
        return { write: async (record: { action: string }) => {
          if (auditFault.armed && auditFault.passes > 0) auditFault.passes -= 1
          else if (auditFault.armed) { auditFault.hits += 1; throw new Error("injected audit failure") }
          if (sink !== undefined) await sink.write(record as never)
          audits.push(record)
        } }
      },
    },
  } as never)
  const config = defineOperationsConfig({ environment, operator: (request) => requestFor(request, options.scope, "2020-01-01T00:00:00.000Z"), authorize: options.authorize ?? options.env?.authorize ?? allowAll, ...ports })
  const runner: AdminRunner = createAdminRunner(config)
  return { run: (action) => runner.run(action), audits }
}

/** Builds the harness on first use: the scenarios are declared before the database (and so the stores) exist. */
export function lazyHarness(make: () => AdminHarness): AdminHarness {
  let built: AdminHarness | undefined
  const get = () => (built ??= make())
  return { run: (action) => get().run(action), get audits() { return get().audits } }
}

const DENY: OperationsConfig["authorize"] = () => ({ allowed: false, reason: "policy" }) as never

export interface JobAdminDriver {
  readonly label: string
  readonly store: JobStore & JobAdminPort & JobRetentionPort
  /** The application's binding of the same stores; `joinsOperationTransaction` is false where they cannot (D1). */
  readonly ports: AdminPortsBinding<AdminJobPorts>
  readonly env?: AdminEnvironmentDriver
  /** Moves the completion time of every finished job `days` into the past, with the database's own SQL. */
  ageFinishedJobs?(days: number): Promise<void>
  reset(): Promise<void>
}

export function defineJobAdminScenarios(driver: JobAdminDriver): void {
  const { store } = driver
  const joins = commitsWithAudit(driver.ports)
  const SYSTEM = requesterOf("sys")
  const enqueue = (requester: ReturnType<typeof requesterOf>, scope: Parameters<typeof executionScopeOf>[0], jobType = "admin.job"): Promise<StoredJob> =>
    store.enqueue({ requester, job: { executionScope: executionScopeOf(scope), jobType, jobVersion: 1, payload: { n: 1 }, runAt: new Date(0), maxAttempts: 3 } })
  const claimStarted = async (requester: ReturnType<typeof requesterOf>, id: string): Promise<StoredJob> => {
    const claimed = await store.claimDue({ limit: 50, workerId: "w1", leaseDurationMs: 3_600_000, requester, now: new Date() })
    const found = claimed.find((job) => job.id === id)!
    const started = await store.start!({ jobId: found.id, fence: found.fence! })
    return started.job!
  }
  const fail = async (job: StoredJob, status: "failed" | "dead_letter") => { await store.markFailed({ jobId: job.id, fence: job.fence!, attempt: job.currentAttempt, error: "boom", status }) }
  const tenant = lazyHarness(() => adminHarness({ jobs: driver.ports }, { scope: { kind: "tenant", tenantId: "t1" }, ...(driver.env === undefined ? {} : { env: driver.env }) }))

  it(`jobs list pages newest first inside the requester's scope only (${driver.label})`, async () => {
    await driver.reset()
    const mine = [await enqueue(requesterOf("t1"), "t1"), await enqueue(requesterOf("t1"), "t1"), await enqueue(requesterOf("t1"), "t1", "other.type")]
    await enqueue(requesterOf("t2"), "t2"); await enqueue(SYSTEM, "system")
    const first = await tenant.run({ action: "jobs.list", limit: 2 }) as { rows: { id: string }[]; pageInfo: { nextCursor: string | null } }
    expect(first.rows.map((row) => row.id)).toEqual([mine[2]!.id, mine[1]!.id])
    expect(first.pageInfo.nextCursor).toBe(mine[1]!.id)
    const second = await tenant.run({ action: "jobs.list", limit: 2, cursor: first.pageInfo.nextCursor! }) as { rows: { id: string }[]; pageInfo: { nextCursor: string | null } }
    expect(second.rows.map((row) => row.id)).toEqual([mine[0]!.id])
    expect(second.pageInfo.nextCursor).toBeNull()
    const typed = await tenant.run({ action: "jobs.list", jobType: "other.type" }) as { rows: { id: string }[] }
    expect(typed.rows.map((row) => row.id)).toEqual([mine[2]!.id])
    const none = await tenant.run({ action: "jobs.list", status: "failed" }) as { rows: unknown[] }
    expect(none.rows).toEqual([])
  })

  it.runIf(joins)(`jobs retry requeues only failed and dead-lettered jobs, resets attempts and leaves a leased job alone (${driver.label})`, async () => {
    await driver.reset()
    const dead = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    await fail(dead, "dead_letter")
    const failed = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    await fail(failed, "failed")
    const running = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    const pending = await enqueue(requesterOf("t1"), "t1")
    const foreign = await claimStarted(requesterOf("t2"), (await enqueue(requesterOf("t2"), "t2")).id)
    await fail(foreign, "failed")

    expect(await tenant.run({ action: "jobs.retry", jobId: dead.id, confirm: true })).toEqual({ applied: true })
    expect(await tenant.run({ action: "jobs.retry", jobId: failed.id, confirm: true })).toEqual({ applied: true })
    const view = await tenant.run({ action: "jobs.get", jobId: dead.id }) as { status: string; attempts: number; leaseOwner: string | null; lastError: string | null }
    expect(view).toMatchObject({ status: "pending", attempts: 0, leaseOwner: null, lastError: "boom" })
    // The lease of a running job is never taken, a pending job has nothing to retry, and another tenant's job is out of reach.
    expect(await tenant.run({ action: "jobs.retry", jobId: running.id, confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await tenant.run({ action: "jobs.retry", jobId: pending.id, confirm: true })).toMatchObject({ applied: false })
    await expect(tenant.run({ action: "jobs.retry", jobId: foreign.id, confirm: true })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await store.getById({ id: foreign.id, requester: requesterOf("t2") }))?.status).toBe("failed")
    expect((await store.getById({ id: running.id, requester: requesterOf("t1") }))?.leaseOwner).toBe("w1")
    // The requeued job is claimable again with a fresh fence.
    const again = await store.claimDue({ limit: 10, workerId: "w2", leaseDurationMs: 60_000, requester: requesterOf("t1"), now: new Date() })
    expect(again.map((job) => job.id).sort()).toEqual([dead.id, failed.id, pending.id].sort())
  })

  it.runIf(joins)(`jobs cancel of a leased job needs force and then fences the owner out (${driver.label})`, async () => {
    await driver.reset()
    const running = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    await expect(tenant.run({ action: "jobs.cancel", jobId: running.id, confirm: true })).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await store.getById({ id: running.id, requester: requesterOf("t1") }))?.status).toBe("running")
    expect(await tenant.run({ action: "jobs.cancel", jobId: running.id, confirm: true, force: true, reason: "operator" })).toEqual({ applied: true })
    const cancelled = await store.getById({ id: running.id, requester: requesterOf("t1") })
    expect(cancelled).toMatchObject({ status: "cancelled", leaseOwner: null, claimToken: null })
    // The former owner's fenced write loses.
    const late = await store.markSucceeded({ jobId: running.id, fence: running.fence!, attempt: running.currentAttempt })
    expect(late.applied).toBe(false)
    expect((await store.getById({ id: running.id, requester: requesterOf("t1") }))?.status).toBe("cancelled")
    // A finished job cannot be cancelled again.
    expect(await tenant.run({ action: "jobs.cancel", jobId: running.id, confirm: true })).toMatchObject({ applied: false })
  })

  it.runIf(joins)(`jobs actions are denied by the application's policy before the store is touched, and audited when they run (${driver.label})`, async () => {
    await driver.reset()
    const job = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    await fail(job, "failed")
    const denied = adminHarness({ jobs: driver.ports }, { scope: { kind: "tenant", tenantId: "t1" }, authorize: DENY, ...(driver.env === undefined ? {} : { env: driver.env }) })
    await expect(denied.run({ action: "jobs.retry", jobId: job.id, confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(denied.run({ action: "jobs.list" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await store.getById({ id: job.id, requester: requesterOf("t1") }))?.status).toBe("failed")
    expect(await auditedAction(tenant, driver.env, "admin.jobs.retry", () => tenant.run({ action: "jobs.retry", jobId: job.id, confirm: true }))).toBe(true)
  })
}

export interface WorkflowAdminDriver {
  readonly label: string
  readonly store: WorkflowStore & WorkflowAdminPort
  readonly ports: AdminPortsBinding<AdminWorkflowPorts>
  readonly env?: AdminEnvironmentDriver
  reset(): Promise<void>
}

export function defineWorkflowAdminScenarios(driver: WorkflowAdminDriver): void {
  const { store } = driver
  const joins = commitsWithAudit(driver.ports)
  const TENANT: ExecutionScope = { kind: "tenant", tenantId: "t1" }
  const OTHER: ExecutionScope = { kind: "tenant", tenantId: "t2" }
  const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }
  const start = (id: string, executionScope: ExecutionScope, workflowType = "order", workflowVersion = 1) => store.start({ id, workflowType, workflowVersion, executionScope, initialStep: "pay", variables: { amount: 1 } })
  const tenant = lazyHarness(() => adminHarness({ workflows: driver.ports }, { scope: TENANT, ...(driver.env === undefined ? {} : { env: driver.env }) }))
  const platform = lazyHarness(() => adminHarness({ workflows: driver.ports }, { scope: PLATFORM, ...(driver.env === undefined ? {} : { env: driver.env }) }))

  /** Drives an instance to compensation_failed through the store's own claim and commit. */
  async function compensationFailed(id: string, scope: ExecutionScope): Promise<WorkflowInstance> {
    await start(id, scope)
    const [claim] = (await store.claimDue({ workerId: "w1", limit: 100, leaseDurationMs: 60_000 })).filter((candidate) => candidate.instance.id === id)
    const now = new Date()
    const compensating: WorkflowInstance = { ...claim!.instance, status: "compensating", compensationStack: ["undo"] }
    const next = failCompensation(compensating, createWorkflowFailure({ code: "UNDO_FAILED", message: "undo failed", step: "undo", phase: "compensate", attempt: 3, at: now }), now)
    expect(await store.commit({ instanceId: id, revision: claim!.instance.revision, fence: claim!.fence }, next)).toBe(true)
    return next
  }

  it(`workflows list filters by exact definition version, alone and with the other filters (${driver.label})`, async () => {
    await driver.reset()
    await start("wf-1", TENANT, "order", 1); await start("wf-2", TENANT, "order", 2); await start("wf-3", TENANT, "refund", 2)
    await start("wf-4", OTHER, "order", 2); await start("wf-5", TENANT, "order", 3); await start("wf-6", PLATFORM, "order", 2)
    const ids = async (action: Record<string, unknown>) => ((await platform.run({ action: "workflows.list", ...action })) as { rows: { id: string }[] }).rows.map((row) => row.id)
    expect(await ids({ workflowVersion: 1 })).toEqual(["wf-1"])
    expect(await ids({ workflowVersion: 2 })).toEqual(["wf-2", "wf-3", "wf-4", "wf-6"])
    expect(await ids({ workflowVersion: 3 })).toEqual(["wf-5"])
    expect(await ids({ workflowVersion: 4 })).toEqual([])
    expect(await ids({ workflowVersion: 2, workflowType: "order" })).toEqual(["wf-2", "wf-4", "wf-6"])
    expect(await ids({ workflowVersion: 2, scope: TENANT })).toEqual(["wf-2", "wf-3"])
    expect(await ids({ workflowVersion: 2, scope: TENANT, workflowType: "refund" })).toEqual(["wf-3"])
    expect(await ids({ workflowVersion: 2, status: "failed" })).toEqual([])
    // paged: the cursor and the version filter agree
    const first = await platform.run({ action: "workflows.list", workflowVersion: 2, limit: 2 }) as { rows: { id: string; workflowVersion: number }[]; pageInfo: { nextCursor: string | null } }
    expect(first.rows.map((row) => row.id)).toEqual(["wf-2", "wf-3"]); expect(first.rows.every((row) => row.workflowVersion === 2)).toBe(true)
    expect(await ids({ workflowVersion: 2, limit: 2, cursor: first.pageInfo.nextCursor! })).toEqual(["wf-4", "wf-6"])
    // a tenant operator still sees its own tenant only
    expect(((await tenant.run({ action: "workflows.list", workflowVersion: 2 })) as { rows: { id: string }[] }).rows.map((row) => row.id)).toEqual(["wf-2", "wf-3"])
    // a hostile value never reaches the store as SQL
    for (const workflowVersion of ["2 OR 1=1", "2; DROP TABLE x", 0, 2.5]) await expect(platform.run({ action: "workflows.list", workflowVersion } as never)).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    expect(await ids({ workflowVersion: 2 })).toEqual(["wf-2", "wf-3", "wf-4", "wf-6"])
  })

  it(`workflows list filters by status, type and exact scope and pages by id (${driver.label})`, async () => {
    await driver.reset()
    for (const id of ["wf-1", "wf-2", "wf-3"]) await start(id, TENANT)
    await start("wf-4", TENANT, "refund"); await start("wf-5", OTHER); await start("wf-6", PLATFORM)
    const page = await platform.run({ action: "workflows.list", scope: TENANT, limit: 2 }) as { rows: { id: string }[]; pageInfo: { nextCursor: string | null } }
    expect(page.rows.map((row) => row.id)).toEqual(["wf-1", "wf-2"])
    const rest = await platform.run({ action: "workflows.list", scope: TENANT, limit: 2, cursor: page.pageInfo.nextCursor! }) as { rows: { id: string }[]; pageInfo: { nextCursor: string | null } }
    expect(rest.rows.map((row) => row.id)).toEqual(["wf-3", "wf-4"])
    expect(rest.pageInfo.nextCursor).toBeNull()
    expect(((await platform.run({ action: "workflows.list", workflowType: "refund" })) as { rows: { id: string }[] }).rows.map((row) => row.id)).toEqual(["wf-4"])
    expect(((await platform.run({ action: "workflows.list", scope: PLATFORM })) as { rows: { id: string }[] }).rows.map((row) => row.id)).toEqual(["wf-6"])
    expect(((await platform.run({ action: "workflows.list", status: "failed" })) as { rows: unknown[] }).rows).toEqual([])
    // A tenant operator sees its own tenant only and may not ask for another's.
    expect(((await tenant.run({ action: "workflows.list" })) as { rows: { id: string }[] }).rows.map((row) => row.id)).toEqual(["wf-1", "wf-2", "wf-3", "wf-4"])
    await expect(tenant.run({ action: "workflows.list", scope: OTHER })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(tenant.run({ action: "workflows.get", instanceId: "wf-5" })).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it.runIf(joins)(`workflows retry reopens compensation_failed once, with a fresh budget, and refuses everything else (${driver.label})`, async () => {
    await driver.reset()
    const failed = await compensationFailed("wf-c1", TENANT)
    await start("wf-live", TENANT)
    // Differential: the store must land on exactly what the pure state-machine function computes for the instance it read.
    const before = (await store.get("wf-c1"))!
    const expected = retryWorkflowCompensation(before, new Date())
    expect(await tenant.run({ action: "workflows.retry", instanceId: "wf-c1", confirm: true })).toEqual({ applied: true })
    const reopened = await store.get("wf-c1")
    expect(reopened).toMatchObject({ status: expected.status, outcome: expected.outcome, stepAttempt: expected.stepAttempt, wakeAt: expected.wakeAt, revision: expected.revision, compensationStack: expected.compensationStack, leaseOwner: expected.leaseOwner, claimToken: expected.claimToken, failure: expected.failure })
    expect(reopened).toMatchObject({ status: "compensating", stepAttempt: 0, compensationStack: ["undo"], outcome: null, leaseOwner: null, revision: failed.revision + 1 })
    expect(reopened!.failure).toMatchObject({ code: "UNDO_FAILED" })
    expect(await tenant.run({ action: "workflows.retry", instanceId: "wf-c1", confirm: true })).toMatchObject({ applied: false })
    expect(await tenant.run({ action: "workflows.retry", instanceId: "wf-live", confirm: true })).toMatchObject({ applied: false })
    await expect(tenant.run({ action: "workflows.retry", instanceId: "missing", confirm: true })).rejects.toMatchObject({ code: "NOT_FOUND" })
    // The reopened instance is claimable by a worker through the normal path.
    const claims = await store.claimDue({ workerId: "w2", limit: 100, leaseDurationMs: 60_000 })
    expect(claims.map((claim) => claim.instance.id)).toContain("wf-c1")
  })

  it(`reopenCompensation is a compare-and-set on the revision it read (${driver.label})`, async () => {
    await driver.reset()
    await compensationFailed("wf-c2", TENANT)
    const results = await Promise.all([store.reopenCompensation("wf-c2"), store.reopenCompensation("wf-c2"), store.reopenCompensation("wf-c2")])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await store.reopenCompensation("unknown")).toBe(false)
  })

  it.runIf(driver.ports.joinsOperationTransaction)(`workflows cancel and actions are policy-gated and audited (${driver.label})`, async () => {
    await driver.reset()
    await start("wf-x", TENANT)
    const denied = adminHarness({ workflows: driver.ports }, { scope: TENANT, authorize: DENY, ...(driver.env === undefined ? {} : { env: driver.env }) })
    await expect(denied.run({ action: "workflows.cancel", instanceId: "wf-x", confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await store.get("wf-x"))!.status).not.toBe("cancelled")
    expect(await tenant.run({ action: "workflows.cancel", instanceId: "wf-x", confirm: true })).toEqual({ applied: true })
    expect((await store.get("wf-x"))!.status).toBe("cancelled")
    expect(await auditSeen(tenant, driver.env, "admin.workflows.cancel")).toBe(true)
  })
}

export interface OutboxAdminDriver {
  readonly label: string
  readonly store: OutboxStore & OutboxAdminPort & OutboxRetentionPort
  readonly ports: AdminPortsBinding<AdminOutboxPorts>
  readonly env?: AdminEnvironmentDriver
  reset(): Promise<void>
}

export function defineOutboxAdminScenarios(driver: OutboxAdminDriver): void {
  const { store } = driver
  const joins = commitsWithAudit(driver.ports)
  const SCOPE_A = OUTBOX_KEYS[0]!.scopeId
  const SCOPE_B = OUTBOX_KEYS[2]!.scopeId
  const operator = lazyHarness(() => adminHarness({ outbox: driver.ports }, { scope: { kind: "platform", platformKey: "default" }, ...(driver.env === undefined ? {} : { env: driver.env }) }))
  const key = (cell: number) => OUTBOX_KEYS[cell]!

  async function deadLetter(cell: number): Promise<void> {
    await store.append(outboxRecordFor(cell))
    const claimed = await store.claim(key(cell), "w1", 60_000)
    await store.recordFailure(key(cell), outboxClaimFence(claimed!)!, "BROKER_DOWN", 0, 1)
  }

  it(`outbox list pages by key and filters by state and scope, never listing a placeholder (${driver.label})`, async () => {
    await driver.reset()
    await deadLetter(0); await deadLetter(1); await store.append(outboxRecordFor(3)); await deadLetter(2)
    // A claim of an absent key leaves no record behind that a listing could show.
    await expect(store.claim({ messageId: "ghost", scopeId: SCOPE_A }, "w1", 1_000)).rejects.toMatchObject({ code: "CONFLICT" })
    const all = await store.list({ limit: 50 })
    expect(all.records).toHaveLength(4)
    const dead = await store.list({ state: "dead_lettered", scopeId: SCOPE_A })
    expect(dead.records.map((record) => record.envelope.messageId).sort()).toEqual(["o1", "o2"])
    expect((await store.list({ scopeId: SCOPE_B })).records.map((record) => record.envelope.messageId)).toEqual(["o1"])
    const first = await store.list({ limit: 3 })
    expect(first.records).toHaveLength(3)
    expect(first.nextCursor).not.toBeNull()
    const second = await store.list({ limit: 3, cursor: first.nextCursor! })
    expect(second.records).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    const seen = [...first.records, ...second.records].map((record) => `${record.scopeId}|${record.envelope.messageId}`)
    expect(new Set(seen).size).toBe(4)
    // Through the operation, payloads stay out unless asked for.
    const page = await operator.run({ action: "outbox.list", state: "dead_lettered" }) as { rows: Record<string, unknown>[] }
    expect(page.rows).toHaveLength(3)
    expect(page.rows[0]).not.toHaveProperty("payload")
  })

  it.runIf(joins)(`outbox retry requeues exactly the dead-lettered delivery and nothing else (${driver.label})`, async () => {
    await driver.reset()
    await deadLetter(0); await store.append(outboxRecordFor(1))
    // Differential: the stored record equals the pure transition of the record it was.
    const before = (await store.get(key(0)))!
    expect(await operator.run({ action: "outbox.retry", messageId: "o1", scopeId: SCOPE_A, confirm: true })).toEqual({ applied: true })
    expect(await store.get(key(0))).toEqual(requeueOutboxDelivery(before))
    expect(await store.get(key(0))).toMatchObject({ state: "pending", attempt: 0, claim: null })
    // Pending and absent deliveries are refused and unchanged.
    expect(await operator.run({ action: "outbox.retry", messageId: "o2", scopeId: SCOPE_A, confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE", status: "pending" })
    await expect(operator.run({ action: "outbox.retry", messageId: "ghost", scopeId: SCOPE_A, confirm: true })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await store.get(key(1))).toMatchObject({ state: "pending" })
    // The requeued delivery is claimable like any pending one.
    expect(await store.claim(key(0), "w2", 60_000)).toMatchObject({ state: "claimed", attempt: 1 })
    expect(await auditSeen(operator, driver.env, "admin.outbox.retry")).toBe(true)
  })

  it.runIf(joins)(`outbox retry is policy-gated (${driver.label})`, async () => {
    await driver.reset()
    await deadLetter(0)
    const denied = adminHarness({ outbox: driver.ports }, { scope: { kind: "platform", platformKey: "default" }, authorize: DENY, ...(driver.env === undefined ? {} : { env: driver.env }) })
    await expect(denied.run({ action: "outbox.retry", messageId: "o1", scopeId: SCOPE_A, confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await store.get(key(0))).toMatchObject({ state: "dead_lettered" })
  })
}

/**
 * A change and its audit record commit together. With the real persistence provider, an audit write that fails after the action
 * wrote to its store rolls that write back (jobs, workflows, outbox, prune). Where the ports cannot join the operation's transaction
 * (D1), the action is refused before it touches anything.
 */
export function defineAdminAtomicityScenarios(d: { readonly label: string; readonly jobs: JobAdminDriver; readonly workflows: WorkflowAdminDriver; readonly outbox: OutboxAdminDriver }): void {
  const joins = commitsWithAudit(d.jobs.ports)
  const transactional = d.jobs.ports.joinsOperationTransaction
  const TENANT: ExecutionScope = { kind: "tenant", tenantId: "t1" }
  const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }
  const withEnv = (env: AdminEnvironmentDriver | undefined) => (env === undefined ? {} : { env })
  const jobsRun = lazyHarness(() => adminHarness({ jobs: d.jobs.ports }, { scope: TENANT, ...withEnv(d.jobs.env) }))
  const workflowsRun = lazyHarness(() => adminHarness({ workflows: d.workflows.ports }, { scope: TENANT, ...withEnv(d.workflows.env) }))
  const outboxRun = lazyHarness(() => adminHarness({ outbox: d.outbox.ports }, { scope: PLATFORM, ...withEnv(d.outbox.env) }))
  /** Runs the action with its audit write failing; returns the rejection, and proves the failure came from that audit write (the provider reports it as an opaque persistence error). */
  const faulted = async <T>(work: () => Promise<T>): Promise<Error> => {
    const env = d.jobs.env
    if (env?.setAuditFault !== undefined) await env.setAuditFault(true)
    else { auditFault.armed = true; auditFault.hits = 0; auditFault.passes = 0 }
    try {
      const error = await work().then(() => undefined, (caught: unknown) => caught as Error)
      expect(error).toBeInstanceOf(Error)
      // A sink that fails in the harness is counted; a batch's audit insert fails inside the database, which has nothing to count.
      if (env?.setAuditFault === undefined) expect(auditFault.hits).toBe(1)
      return error!
    } finally {
      if (env?.setAuditFault !== undefined) await env.setAuditFault(false)
      auditFault.armed = false
    }
  }

  const jobs = d.jobs.store
  const requester = requesterOf("t1")
  const enqueue = (): Promise<StoredJob> => jobs.enqueue({ requester, job: { executionScope: executionScopeOf("t1"), jobType: "admin.atomic", jobVersion: 1, payload: { n: 1 }, runAt: new Date(0), maxAttempts: 3 } })
  const run = async (id: string): Promise<StoredJob> => {
    const claimed = (await jobs.claimDue({ limit: 50, workerId: "w1", leaseDurationMs: 3_600_000, requester, now: new Date() })).find((job) => job.id === id)!
    return (await jobs.start!({ jobId: claimed.id, fence: claimed.fence! })).job!
  }

  it.runIf(joins)(`a job change, and a job prune, commit with their audit record or not at all (${d.label})`, async () => {
    await d.jobs.reset()
    const dead = await run((await enqueue()).id)
    await jobs.markFailed({ jobId: dead.id, fence: dead.fence!, attempt: dead.currentAttempt, error: "boom", status: "dead_letter" })
    const failure = await faulted(() => jobsRun.run({ action: "jobs.retry", jobId: dead.id, confirm: true }))
    expect(failure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect((await jobs.getById({ id: dead.id, requester }))?.status).toBe("dead_letter")
    expect(await d.jobs.env!.auditRows("admin.jobs.retry")).toBe(0)
    expect(await jobsRun.run({ action: "jobs.retry", jobId: dead.id, confirm: true })).toEqual({ applied: true })
    expect((await jobs.getById({ id: dead.id, requester }))?.status).toBe("pending")
    expect(await d.jobs.env!.auditRows("admin.jobs.retry")).toBe(1)

    const cancelFailure = await faulted(() => jobsRun.run({ action: "jobs.cancel", jobId: dead.id, confirm: true }))
    expect(cancelFailure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect((await jobs.getById({ id: dead.id, requester }))?.status).toBe("pending")
    expect(await d.jobs.env!.auditRows("admin.jobs.cancel")).toBe(0)
    expect(await jobsRun.run({ action: "jobs.cancel", jobId: dead.id, confirm: true })).toEqual({ applied: true })
    expect((await jobs.getById({ id: dead.id, requester }))?.status).toBe("cancelled")
    expect(await d.jobs.env!.auditRows("admin.jobs.cancel")).toBe(1)

    const other = await run((await enqueue()).id)
    await jobs.markFailed({ jobId: other.id, fence: other.fence!, attempt: other.currentAttempt, error: "boom", status: "dead_letter" })
    await d.jobs.ageFinishedJobs!(3)
    const prune = { action: "jobs.prune", olderThanMs: 86_400_000, limit: 1, maxBatches: 5, confirm: true } as const
    const remaining = async () => (await Promise.all([dead.id, other.id].map(async (id) => (await jobs.getById({ id, requester })) !== null))).filter(Boolean).length

    // The first batch's audit write fails: nothing was deleted, nothing is reported as pruned.
    const pruneFailure = await faulted(() => jobsRun.run(prune))
    expect(pruneFailure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect(await remaining()).toBe(2)
    expect(await d.jobs.env!.auditRows("admin.jobs.prune")).toBe(0)

    if (!transactional) {
      // An atomic-batch provider prunes one batch per run: it reports that more remains, and each run is audited once.
      expect(await jobsRun.run(prune)).toMatchObject({ target: "jobs", deleted: 1, batches: 1, stoppedBy: "batches", moreRemaining: true })
      expect(await remaining()).toBe(1)
      // A batch that deleted a full `limit` cannot tell whether more remains, so it says so; the next run finds nothing and is drained.
      expect(await jobsRun.run(prune)).toMatchObject({ target: "jobs", deleted: 1, batches: 1, stoppedBy: "batches", moreRemaining: true })
      expect(await remaining()).toBe(0)
      expect(await jobsRun.run(prune)).toMatchObject({ target: "jobs", deleted: 0, batches: 1, stoppedBy: "drained", moreRemaining: false })
      expect(await d.jobs.env!.auditRows("admin.jobs.prune")).toBe(3)
      return
    }

    // The second batch's audit write fails: the first batch stays deleted and audited, the second changed nothing, and the run says where it stopped.
    auditFault.armed = true; auditFault.hits = 0; auditFault.passes = 1
    let stopped: unknown
    try { stopped = await jobsRun.run(prune) } finally { auditFault.armed = false }
    expect(auditFault.hits).toBe(1)
    expect(stopped).toMatchObject({ target: "jobs", deleted: 1, batches: 1, stoppedBy: "error", moreRemaining: false })
    expect((stopped as { error: string }).error).toMatch(/injected audit failure|Persistence operation failed/)
    expect(await remaining()).toBe(1)
    expect(await d.jobs.env!.auditRows("admin.jobs.prune")).toBe(1)

    // Run again: the remaining job goes in the next batch, the empty batch after it ends the run, and each batch is audited.
    expect(await jobsRun.run(prune)).toMatchObject({ target: "jobs", deleted: 1, batches: 2, stoppedBy: "drained" })
    expect(await remaining()).toBe(0)
    expect(await d.jobs.env!.auditRows("admin.jobs.prune")).toBe(3)
  })

  const workflows = d.workflows.store
  async function compensationFailed(id: string): Promise<void> {
    await workflows.start({ id, workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: { amount: 1 } })
    const [claim] = (await workflows.claimDue({ workerId: "w1", limit: 100, leaseDurationMs: 60_000 })).filter((candidate) => candidate.instance.id === id)
    const now = new Date()
    const next = failCompensation({ ...claim!.instance, status: "compensating", compensationStack: ["undo"] }, createWorkflowFailure({ code: "UNDO_FAILED", message: "undo failed", step: "undo", phase: "compensate", attempt: 3, at: now }), now)
    expect(await workflows.commit({ instanceId: id, revision: claim!.instance.revision, fence: claim!.fence }, next)).toBe(true)
  }

  it.runIf(joins)(`a workflow change commits with its audit record or not at all (${d.label})`, async () => {
    await d.workflows.reset()
    await compensationFailed("wf-atomic")
    const failure = await faulted(() => workflowsRun.run({ action: "workflows.retry", instanceId: "wf-atomic", confirm: true }))
    expect(failure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect((await workflows.get("wf-atomic"))!.status).toBe("compensation_failed")
    expect(await d.workflows.env!.auditRows("admin.workflows.retry")).toBe(0)
    expect(await workflowsRun.run({ action: "workflows.retry", instanceId: "wf-atomic", confirm: true })).toEqual({ applied: true })
    expect((await workflows.get("wf-atomic"))!.status).toBe("compensating")
    expect(await d.workflows.env!.auditRows("admin.workflows.retry")).toBe(1)

    if (!transactional) return
    await workflows.start({ id: "wf-live", workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: {} })
    const cancelFailure = await faulted(() => workflowsRun.run({ action: "workflows.cancel", instanceId: "wf-live", confirm: true }))
    expect(cancelFailure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect((await workflows.get("wf-live"))!.status).toBe("pending")
    expect(await d.workflows.env!.auditRows("admin.workflows.cancel")).toBe(0)
    expect(await workflowsRun.run({ action: "workflows.cancel", instanceId: "wf-live", confirm: true })).toEqual({ applied: true })
    expect((await workflows.get("wf-live"))!.status).toBe("cancelled")
    expect(await d.workflows.env!.auditRows("admin.workflows.cancel")).toBe(1)
  })

  const outbox = d.outbox.store
  it.runIf(joins)(`an outbox change commits with its audit record or not at all (${d.label})`, async () => {
    await d.outbox.reset()
    const key = OUTBOX_KEYS[0]!
    await outbox.append(outboxRecordFor(0))
    const claimed = await outbox.claim(key, "w1", 60_000)
    await outbox.recordFailure(key, outboxClaimFence(claimed!)!, "BROKER_DOWN", 0, 1)
    const failure = await faulted(() => outboxRun.run({ action: "outbox.retry", messageId: "o1", scopeId: key.scopeId, confirm: true }))
    expect(failure.message).toMatch(/injected audit failure|Persistence operation failed/)
    expect(await outbox.get(key)).toMatchObject({ state: "dead_lettered" })
    expect(await d.outbox.env!.auditRows("admin.outbox.retry")).toBe(0)
    expect(await outboxRun.run({ action: "outbox.retry", messageId: "o1", scopeId: key.scopeId, confirm: true })).toEqual({ applied: true })
    expect(await outbox.get(key)).toMatchObject({ state: "pending" })
    expect(await d.outbox.env!.auditRows("admin.outbox.retry")).toBe(1)
  })

  it.runIf(!joins)(`every action that changes data is refused where the stores cannot join the transaction, and nothing is touched (${d.label})`, async () => {
    await d.jobs.reset(); await d.workflows.reset(); await d.outbox.reset()
    const dead = await run((await enqueue()).id)
    await jobs.markFailed({ jobId: dead.id, fence: dead.fence!, attempt: dead.currentAttempt, error: "boom", status: "dead_letter" })
    await workflows.start({ id: "wf-live", workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: {} })
    await outbox.append(outboxRecordFor(0))
    const refusal = /do not join the operation's transaction, so \S+ could not commit atomically with its audit record; it is refused/
    await expect(jobsRun.run({ action: "jobs.retry", jobId: dead.id, confirm: true })).rejects.toThrow(refusal)
    await expect(jobsRun.run({ action: "jobs.cancel", jobId: dead.id, confirm: true })).rejects.toThrow(refusal)
    await expect(jobsRun.run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true })).rejects.toThrow(refusal)
    await expect(workflowsRun.run({ action: "workflows.cancel", instanceId: "wf-live", confirm: true })).rejects.toThrow(refusal)
    await expect(outboxRun.run({ action: "outbox.retry", messageId: "o1", scopeId: OUTBOX_KEYS[0]!.scopeId, confirm: true })).rejects.toThrow(refusal)
    expect((await jobs.getById({ id: dead.id, requester }))?.status).toBe("dead_letter")
    expect((await workflows.get("wf-live"))!.status).toBe("pending")
    expect(await outbox.get(OUTBOX_KEYS[0]!)).toMatchObject({ state: "pending" })
    expect(jobsRun.audits).toEqual([])
    // Reads still work through the same ports.
    expect(await jobsRun.run({ action: "jobs.get", jobId: dead.id })).toMatchObject({ id: dead.id, status: "dead_letter" })
    expect(await workflowsRun.run({ action: "workflows.get", instanceId: "wf-live" })).toMatchObject({ id: "wf-live" })
  })
}

/** Runs `fire` once, after (or before) the first call of `method`: a competing change that lands between an action's read and its write. */
export function interleave<T extends object>(target: T, method: string, when: "before" | "after", fire: () => Promise<unknown>): T {
  let fired = false
  const once = async () => { if (!fired) { fired = true; await fire() } }
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property)
      if (typeof value !== "function") return value
      const call = value as (...args: unknown[]) => Promise<unknown>
      if (property !== method) return (...args: unknown[]) => call.apply(object, args)
      return async (...args: unknown[]) => {
        if (when === "before") await once()
        const result = await call.apply(object, args)
        if (when === "after") await once()
        return result
      }
    },
  })
}

/**
 * A competing change lands between what an action read and what it wrote. On a transaction the write is a compare-and-set on the row
 * (it matches nothing); on a D1 batch the planner's commands are pinned to what it read (the batch aborts, the runner plans again from
 * the new state). Either way the action must report "not applied" exactly as the competitor left the row, change nothing else, and
 * leave one audit record.
 */
export function defineAdminConcurrencyScenarios(d: { readonly label: string; readonly jobs: JobAdminDriver; readonly workflows: WorkflowAdminDriver; readonly outbox: OutboxAdminDriver }): void {
  const TENANT: ExecutionScope = { kind: "tenant", tenantId: "t1" }
  const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }
  const requester = requesterOf("t1")
  const withEnv = (env: AdminEnvironmentDriver | undefined) => (env === undefined ? {} : { env })
  const rows = async (env: AdminEnvironmentDriver | undefined, action: string) => (env === undefined ? 1 : await env.auditRows(action))
  /** The patched ports are made once per underlying ports: a planned action binds again for each attempt, and a competitor fires once. */
  const raced = <T extends object>(binding: AdminPortsBinding<T>, patch: (ports: T) => T): AdminPortsBinding<T> => {
    const made = new WeakMap<T, T>()
    return { ...binding, bind: (persistence) => { const ports = binding.bind(persistence); if (!made.has(ports)) made.set(ports, patch(ports)); return made.get(ports)! } }
  }

  const jobs = d.jobs.store
  const enqueue = (): Promise<StoredJob> => jobs.enqueue({ requester, job: { executionScope: executionScopeOf("t1"), jobType: "admin.race", jobVersion: 1, payload: { n: 1 }, runAt: new Date(0), maxAttempts: 3 } })
  const started = async (id: string): Promise<StoredJob> => {
    const claimed = (await jobs.claimDue({ limit: 50, workerId: "w1", leaseDurationMs: 3_600_000, requester, now: new Date() })).find((job) => job.id === id)!
    return (await jobs.start!({ jobId: claimed.id, fence: claimed.fence! })).job!
  }
  const deadLetter = async (): Promise<StoredJob> => {
    const job = await started((await enqueue()).id)
    await jobs.markFailed({ jobId: job.id, fence: job.fence!, attempt: job.currentAttempt, error: "boom", status: "dead_letter" })
    return job
  }

  it.runIf(commitsWithAudit(d.jobs.ports))(`jobs retry loses a race with another retry: not applied, one audit record (${d.label})`, async () => {
    await d.jobs.reset()
    const job = await deadLetter()
    const harness = adminHarness({ jobs: raced(d.jobs.ports, (ports) => ({ ...ports, store: interleave(ports.store, "getById", "after", () => jobs.requeue({ jobId: job.id, requester })) })) }, { scope: TENANT, ...withEnv(d.jobs.env) })
    expect(await harness.run({ action: "jobs.retry", jobId: job.id, confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await jobs.getById({ id: job.id, requester })).toMatchObject({ status: "pending", currentAttempt: 0 })
    expect(await rows(d.jobs.env, "admin.jobs.retry")).toBe(1)
  })

  it.runIf(commitsWithAudit(d.jobs.ports))(`jobs cancel loses a race with another cancel: not applied, the job is cancelled once (${d.label})`, async () => {
    await d.jobs.reset()
    const job = await enqueue()
    const harness = adminHarness({ jobs: raced(d.jobs.ports, (ports) => ({ ...ports, store: interleave(ports.store, "getById", "after", () => jobs.cancel({ jobId: job.id, requester, reason: "other operator" })) })) }, { scope: TENANT, ...withEnv(d.jobs.env) })
    expect(await harness.run({ action: "jobs.cancel", jobId: job.id, confirm: true, reason: "this operator" })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await jobs.getById({ id: job.id, requester })).toMatchObject({ status: "cancelled", lastError: "other operator" })
    expect(await rows(d.jobs.env, "admin.jobs.cancel")).toBe(1)
  })

  it.runIf(commitsWithAudit(d.jobs.ports))(`jobs prune never deletes a job that stopped being prunable after the candidates were read (${d.label})`, async () => {
    await d.jobs.reset()
    const ids = [(await deadLetter()).id, (await deadLetter()).id, (await deadLetter()).id].sort()
    await d.jobs.ageFinishedJobs!(3)
    const planned = d.jobs.ports.atomicBatch === true
    const harness = adminHarness({
      jobs: raced(d.jobs.ports, (ports) => ({
        ...ports,
        // A batch plans (reads the candidates) and then commits: the competitor lands in between. A transaction reads and deletes inside one
        // call, so the competitor lands before it and the delete's own re-check is what keeps the job.
        ...(planned ? { batch: interleave(ports.batch!, "prune", "after", () => jobs.requeue({ jobId: ids[0]!, requester })) } : { retention: interleave(ports.retention!, "prune", "before", () => jobs.requeue({ jobId: ids[0]!, requester })) }),
      })),
    }, { scope: TENANT, ...withEnv(d.jobs.env) })
    const pruned = await harness.run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true })
    expect(pruned).toMatchObject({ target: "jobs", deleted: 2 })
    expect(await jobs.getById({ id: ids[0]!, requester })).toMatchObject({ status: "pending" })
    expect(await jobs.getById({ id: ids[1]!, requester })).toBeNull()
    expect(await jobs.getById({ id: ids[2]!, requester })).toBeNull()
    expect(await rows(d.jobs.env, "admin.jobs.prune")).toBe(1)
  })

  const workflows = d.workflows.store
  it.runIf(commitsWithAudit(d.workflows.ports))(`workflows retry loses a race with another reopen: not applied, reopened once (${d.label})`, async () => {
    await d.workflows.reset()
    await workflows.start({ id: "wf-race", workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: {} })
    const [claim] = (await workflows.claimDue({ workerId: "w1", limit: 100, leaseDurationMs: 60_000 })).filter((candidate) => candidate.instance.id === "wf-race")
    const now = new Date()
    const failed = failCompensation({ ...claim!.instance, status: "compensating", compensationStack: ["undo"] }, createWorkflowFailure({ code: "UNDO_FAILED", message: "undo failed", step: "undo", phase: "compensate", attempt: 3, at: now }), now)
    expect(await workflows.commit({ instanceId: "wf-race", revision: claim!.instance.revision, fence: claim!.fence }, failed)).toBe(true)
    const harness = adminHarness({ workflows: raced(d.workflows.ports, (ports) => ({ ...ports, store: interleave(ports.store, "get", "after", () => workflows.reopenCompensation("wf-race")) })) }, { scope: TENANT, ...withEnv(d.workflows.env) })
    expect(await harness.run({ action: "workflows.retry", instanceId: "wf-race", confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await workflows.get("wf-race")).toMatchObject({ status: "compensating", revision: failed.revision + 1 })
    expect(await rows(d.workflows.env, "admin.workflows.retry")).toBe(1)
  })

  const outbox = d.outbox.store
  const key = OUTBOX_KEYS[0]!
  async function deadLettered(): Promise<void> {
    await outbox.append(outboxRecordFor(0))
    const claimed = await outbox.claim(key, "w1", 60_000)
    await outbox.recordFailure(key, outboxClaimFence(claimed!)!, "BROKER_DOWN", 0, 1)
  }
  it.runIf(commitsWithAudit(d.outbox.ports))(`outbox retry loses a race with another requeue: not applied, requeued once (${d.label})`, async () => {
    await d.outbox.reset()
    await deadLettered()
    const harness = adminHarness({ outbox: raced(d.outbox.ports, (ports) => ({ ...ports, store: interleave(ports.store, "get", "after", () => outbox.requeue(key)) })) }, { scope: PLATFORM, ...withEnv(d.outbox.env) })
    expect(await harness.run({ action: "outbox.retry", messageId: "o1", scopeId: key.scopeId, confirm: true })).toMatchObject({ applied: false, reason: "INVALID_STATE" })
    expect(await outbox.get(key)).toMatchObject({ state: "pending", attempt: 0, claim: null })
    expect(await rows(d.outbox.env, "admin.outbox.retry")).toBe(1)
  })

  it.runIf(commitsWithAudit(d.outbox.ports))(`outbox prune deletes the published deliveries past the window and keeps the rest (${d.label})`, async () => {
    await d.outbox.reset()
    for (const cell of [0, 1, 3]) {
      await outbox.append(outboxRecordFor(cell))
      if (cell === 3) continue
      const claimed = await outbox.claim(OUTBOX_KEYS[cell]!, "w1", 60_000)
      await outbox.markPublished(OUTBOX_KEYS[cell]!, outboxClaimFence(claimed!)!)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    const harness = adminHarness({ outbox: d.outbox.ports }, { scope: PLATFORM, ...withEnv(d.outbox.env) })
    const pruned = await harness.run({ action: "outbox.prune", publishedTtlMs: 10, confirm: true })
    expect(pruned).toMatchObject({ target: "outbox", deleted: 2 })
    expect(await outbox.get(OUTBOX_KEYS[0]!)).toBeNull()
    expect(await outbox.get(OUTBOX_KEYS[1]!)).toBeNull()
    expect(await outbox.get(OUTBOX_KEYS[3]!)).toMatchObject({ state: "pending" })
    expect(await rows(d.outbox.env, "admin.outbox.prune")).toBe(1)
  })
}
