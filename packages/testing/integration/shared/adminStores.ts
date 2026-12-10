import { expect, it } from "vitest"
import type { ExecutionScope } from "@xonava/core/domain"
import { createAdminRunner, defineOperationsConfig, type AdminRunner, type OperationsConfig } from "@xonava/core/admin"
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

export function adminHarness(ports: Pick<OperationsConfig, "jobs" | "workflows" | "outbox">, options: { scope?: ExecutionScope; authorize?: OperationsConfig["authorize"] } = {}): AdminHarness {
  const audits: { action: string }[] = []
  let counter = 0
  const environment = createOperationContext({
    persistence: transactionProvider() as never, runtimeCapabilities: { deferredExecution: false, cache: false },
    clock: { now: () => new Date() }, idGenerator: () => `admin-${++counter}`,
    auditSinkFactory: { create: () => ({ write: async (record: { action: string }) => { audits.push(record) } }) },
  } as never)
  const config = defineOperationsConfig({ environment, operator: (request) => requestFor(request, options.scope, "2020-01-01T00:00:00.000Z"), authorize: options.authorize ?? allowAll, ...ports })
  const runner: AdminRunner = createAdminRunner(config)
  return { run: (action) => runner.run(action), audits }
}

/** Builds the harness on first use: the scenarios are declared before the database (and so the stores) exist. */
function lazyHarness(make: () => AdminHarness): AdminHarness {
  let built: AdminHarness | undefined
  const get = () => (built ??= make())
  return { run: (action) => get().run(action), get audits() { return get().audits } }
}

const DENY: OperationsConfig["authorize"] = () => ({ allowed: false, reason: "policy" }) as never

export interface JobAdminDriver {
  readonly label: string
  readonly store: JobStore & JobAdminPort & JobRetentionPort
  reset(): Promise<void>
}

export function defineJobAdminScenarios(driver: JobAdminDriver): void {
  const { store } = driver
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
  const tenant = lazyHarness(() => adminHarness({ jobs: { store, admin: store, retention: store } }, { scope: { kind: "tenant", tenantId: "t1" } }))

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

  it(`jobs retry requeues only failed and dead-lettered jobs, resets attempts and leaves a leased job alone (${driver.label})`, async () => {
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

  it(`jobs cancel of a leased job needs force and then fences the owner out (${driver.label})`, async () => {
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

  it(`jobs actions are denied by the application's policy before the store is touched, and audited when they run (${driver.label})`, async () => {
    await driver.reset()
    const job = await claimStarted(requesterOf("t1"), (await enqueue(requesterOf("t1"), "t1")).id)
    await fail(job, "failed")
    const denied = adminHarness({ jobs: { store, admin: store, retention: store } }, { scope: { kind: "tenant", tenantId: "t1" }, authorize: DENY })
    await expect(denied.run({ action: "jobs.retry", jobId: job.id, confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(denied.run({ action: "jobs.list" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await store.getById({ id: job.id, requester: requesterOf("t1") }))?.status).toBe("failed")
    const before = tenant.audits.length
    await tenant.run({ action: "jobs.retry", jobId: job.id, confirm: true })
    expect(tenant.audits.slice(before).map((record) => record.action)).toEqual(["admin.jobs.retry"])
  })
}

export interface WorkflowAdminDriver {
  readonly label: string
  readonly store: WorkflowStore & WorkflowAdminPort
  reset(): Promise<void>
}

export function defineWorkflowAdminScenarios(driver: WorkflowAdminDriver): void {
  const { store } = driver
  const TENANT: ExecutionScope = { kind: "tenant", tenantId: "t1" }
  const OTHER: ExecutionScope = { kind: "tenant", tenantId: "t2" }
  const PLATFORM: ExecutionScope = { kind: "platform", platformKey: "default" }
  const start = (id: string, executionScope: ExecutionScope, workflowType = "order") => store.start({ id, workflowType, workflowVersion: 1, executionScope, initialStep: "pay", variables: { amount: 1 } })
  const tenant = lazyHarness(() => adminHarness({ workflows: { store, admin: store } }, { scope: TENANT }))
  const platform = lazyHarness(() => adminHarness({ workflows: { store, admin: store } }, { scope: PLATFORM }))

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

  it(`workflows retry reopens compensation_failed once, with a fresh budget, and refuses everything else (${driver.label})`, async () => {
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

  it(`workflows cancel and actions are policy-gated and audited (${driver.label})`, async () => {
    await driver.reset()
    await start("wf-x", TENANT)
    const denied = adminHarness({ workflows: { store, admin: store } }, { scope: TENANT, authorize: DENY })
    await expect(denied.run({ action: "workflows.cancel", instanceId: "wf-x", confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await store.get("wf-x"))!.status).not.toBe("cancelled")
    expect(await tenant.run({ action: "workflows.cancel", instanceId: "wf-x", confirm: true })).toEqual({ applied: true })
    expect((await store.get("wf-x"))!.status).toBe("cancelled")
    expect(tenant.audits.map((record) => record.action)).toContain("admin.workflows.cancel")
  })
}

export interface OutboxAdminDriver {
  readonly label: string
  readonly store: OutboxStore & OutboxAdminPort & OutboxRetentionPort
  reset(): Promise<void>
}

export function defineOutboxAdminScenarios(driver: OutboxAdminDriver): void {
  const { store } = driver
  const SCOPE_A = OUTBOX_KEYS[0]!.scopeId
  const SCOPE_B = OUTBOX_KEYS[2]!.scopeId
  const operator = lazyHarness(() => adminHarness({ outbox: { store, admin: store, retention: store } }, { scope: { kind: "platform", platformKey: "default" } }))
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

  it(`outbox retry requeues exactly the dead-lettered delivery and nothing else (${driver.label})`, async () => {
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
    expect(operator.audits.map((record) => record.action)).toContain("admin.outbox.retry")
  })

  it(`outbox retry is policy-gated (${driver.label})`, async () => {
    await driver.reset()
    await deadLetter(0)
    const denied = adminHarness({ outbox: { store, admin: store, retention: store } }, { scope: { kind: "platform", platformKey: "default" }, authorize: DENY })
    await expect(denied.run({ action: "outbox.retry", messageId: "o1", scopeId: SCOPE_A, confirm: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await store.get(key(0))).toMatchObject({ state: "dead_lettered" })
  })
}
