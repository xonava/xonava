import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { atomicBatchAdminPorts, isDestructiveAdminAction, staticAdminPorts, type AdminAuthorizer, type AdminPortsBinding, type AdminJobPorts, type AdminOutboxPorts, type AdminWorkflowPorts } from "@xonava/core/admin"
import { Predicate } from "@xonava/core/domain"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan } from "@xonava/core/security"
import {
  D1AtomicRecordBackend, D1_ADMIN_WRITABLE_FIELDS, DrizzleD1SequenceStore, DrizzleD1TemporalHistoryStore, DrizzleD1WorkflowStore, DrizzleEntityRegistry, createD1JobAdminBatch, createD1OutboxAdminBatch, createD1WorkflowAdminBatch,
  DrizzleD1JobProgressStore, createDrizzleD1Adapter, createDrizzleD1OutboxStore, createDrizzleD1OutboxTableRetention, createDrizzleJobStore, createDrizzlePersistenceProvider,
} from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineDryRunCountScenarios } from "../shared/dryRunCounts.js"
import { defineRetentionAdminScenarios } from "../shared/retentionAdmin.js"
import { defineWorkflowPinningScenarios, pinningRegistry } from "../shared/workflowPinning.js"
import { adminHarness, defineAdminAtomicityScenarios, defineAdminConcurrencyScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios, interleave, type AdminEnvironmentDriver } from "../shared/adminStores.js"
import { executionScopeOf, requesterOf } from "../shared/jobStoreDifferentialModel.js"
import { outboxRecordFor, OUTBOX_KEYS } from "../shared/deliveryStoreDifferentialModel.js"

const schema = createD1FrameworkSchema()
const { jobs, jobExecutions: execs } = schema

/** The application's authorizer on D1: an unrestricted mutation plan that lists the framework columns an operator action writes. */
const authorizeD1: AdminAuthorizer = ({ action, operation }) => {
  if (!isDestructiveAdminAction(action)) return { allowed: true }
  const request = operation.request!
  return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(D1_ADMIN_WRITABLE_FIELDS) }) }
}

describe("D1 operator actions on the real stores", () => {
  let fixture: D1Fixture
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => { const value = (get() as never)[property as never] as unknown; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(get()) : value } })
  let adapter: ReturnType<typeof createDrizzleD1Adapter> | undefined
  const session = () => (adapter ??= createDrizzleD1Adapter(drizzle(fixture.db as never) as never))
  let jobStore: ReturnType<typeof createDrizzleJobStore> | undefined
  const jobConfig = () => ({ jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) as const
  const jobsStore = () => (jobStore ??= createDrizzleJobStore(session().repository, jobConfig()))
  let workflows: DrizzleD1WorkflowStore | undefined
  let outbox: ReturnType<typeof createDrizzleD1OutboxStore> | undefined
  const encodeKey = (key: OutboxDeliveryKey) => `${key.scopeId}:${key.messageId}`
  const recordTable = "framework_outbox_delivery_records"
  const backend = () => new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: recordTable, encodeKey })
  const registry = new DrizzleEntityRegistry()
  let persistence: ReturnType<typeof createDrizzlePersistenceProvider> | undefined
  const provider = () => (persistence ??= createDrizzlePersistenceProvider({ db: session(), registry, auditTable: schema.auditRecords, mutationAssertionTable: schema.idempotencyAssertions }))

  beforeAll(async () => {
    fixture = await openShippedD1Database()
    await fixture.db.exec("CREATE TABLE admin_audit_fault (armed INTEGER)")
    await fixture.db.exec("CREATE TRIGGER admin_audit_fault_trigger BEFORE INSERT ON audit_records WHEN (SELECT count(*) FROM admin_audit_fault) > 0 BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END")
  })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  const all = async <T>(sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as T[]

  const env: AdminEnvironmentDriver = {
    // The one provider every action runs on: its own audit table, its guard table and the registry the planners register into.
    get persistence() { return provider() },
    // A batch writes its audit record itself; the sink of the harness is never called.
    auditSinkFactory: { create: () => ({ write: async () => undefined }) },
    authorize: authorizeD1,
    auditRows: async (action) => Number((await all<{ n: number }>("SELECT count(*) AS n FROM audit_records WHERE action = ?", action))[0]!.n),
    setAuditFault: async (armed) => { await run("DELETE FROM admin_audit_fault"); if (armed) await run("INSERT INTO admin_audit_fault (armed) VALUES (1)") },
  }

  const jobStoreProxy = lazy(jobsStore) as never as Parameters<typeof defineJobAdminScenarios>[0]["store"]
  const workflowStoreProxy = lazy(() => (workflows ??= new DrizzleD1WorkflowStore(fixture.db as never)))
  const outboxStoreProxy = lazy(() => (outbox ??= createDrizzleD1OutboxStore(backend())))
  let planned: { jobs: AdminJobPorts; workflows: AdminWorkflowPorts; outbox: AdminOutboxPorts } | undefined
  const plannedPorts = () => (planned ??= {
    jobs: { store: jobStoreProxy, admin: jobStoreProxy, retention: jobStoreProxy, progressRetention: new DrizzleD1JobProgressStore(fixture.db as never), batch: createD1JobAdminBatch({ registry, db: session().repository, jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) },
    workflows: { store: workflowStoreProxy, admin: workflowStoreProxy, signalRetention: workflowStoreProxy, batch: createD1WorkflowAdminBatch({ registry, workflowsTable: schema.workflows }), registry: pinningRegistry() },
    outbox: { store: outboxStoreProxy, admin: outboxStoreProxy, retention: outboxStoreProxy, tableRetention: createDrizzleD1OutboxTableRetention(session().repository, schema.outboxEvents, { delivery: outboxStoreProxy }), batch: createD1OutboxAdminBatch({ registry, database: fixture.db as never, recordsTable: schema.outboxDeliveryRecords, tableName: recordTable, encodeKey }) },
  })
  const planning = <T extends object>(pick: (ports: NonNullable<typeof planned>) => T): AdminPortsBinding<T> => ({ ...atomicBatchAdminPorts({} as T), bind: () => pick(plannedPorts()) })

  const resetAudit = () => run("DELETE FROM audit_records")
  const jobsReset = async () => { await run("DELETE FROM job_progress"); await run("DELETE FROM job_executions"); await run("DELETE FROM jobs"); await resetAudit() }
  const workflowsReset = async () => { await run("DELETE FROM framework_workflow_signals"); await run("DELETE FROM framework_workflows"); await resetAudit() }
  const outboxReset = async () => { await run("DELETE FROM framework_outbox_delivery_records"); await resetAudit() }
  const ageFinishedJobs = async (days: number) => { await run("UPDATE jobs SET completed_at = completed_at - ? WHERE completed_at IS NOT NULL", days * 86_400_000) }

  const jobsDriver = { label: "d1", store: jobStoreProxy, ports: planning((ports) => ports.jobs), env, ageFinishedJobs, reset: jobsReset }
  const workflowsDriver = { label: "d1", store: workflowStoreProxy, ports: planning((ports) => ports.workflows), env, reset: workflowsReset }
  const outboxDriver = { label: "d1", store: outboxStoreProxy, ports: planning((ports) => ports.outbox), env, reset: outboxReset }
  defineJobAdminScenarios(jobsDriver)
  defineWorkflowAdminScenarios(workflowsDriver)
  defineWorkflowPinningScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
  // The instance, temporal and sequence prunes read another table's row (or a counter keyed by three columns), so D1 plans no batch for them: every one is refused.
  defineRetentionAdminScenarios({
    label: "d1", env, refused: true,
    workflows: { store: workflowStoreProxy, ports: { ...atomicBatchAdminPorts({} as AdminWorkflowPorts), bind: () => ({ ...plannedPorts().workflows, instanceRetention: workflowStoreProxy as never }) }, reset: workflowsReset, age: async (ids, days) => { for (const id of ids) await run("UPDATE framework_workflows SET updated_at_ms = ? WHERE id = ?", Date.now() - days * 86_400_000, id) }, ids: async () => (await all<{ id: string }>("SELECT id FROM framework_workflows")).map((row) => row.id) },
    temporal: { ...atomicBatchAdminPorts({} as never), bind: () => ({ retention: new DrizzleD1TemporalHistoryStore(fixture.db as never) }) },
    sequence: { ports: { ...atomicBatchAdminPorts({} as never), bind: () => ({ retention: new DrizzleD1SequenceStore(fixture.db as never), definitions: [{ name: "invoice", reset: "month", timeZone: "UTC", periodFormat: "iso" }] as never }) }, seed: async () => {}, periods: async () => [] },
  })
  const temporalRefused = { ...atomicBatchAdminPorts({} as never), bind: () => ({ retention: new DrizzleD1TemporalHistoryStore(fixture.db as never) }) }
  const sequenceRefused = { ...atomicBatchAdminPorts({} as never), bind: () => ({ retention: new DrizzleD1SequenceStore(fixture.db as never), definitions: [{ name: "invoice", reset: "month", timeZone: "UTC", periodFormat: "iso" }] as never }) }
  const tableNames = { jobs: "jobs", job_progress: "job_progress", workflow_signals: "framework_workflow_signals", workflows: "framework_workflows", temporal_revisions: "framework_temporal_revisions", temporal_snapshots: "framework_temporal_snapshots", sequences: "framework_sequences", outbox_delivery_records: "framework_outbox_delivery_records" } as const
  defineDryRunCountScenarios({
    label: "d1", env, jobs: jobsDriver, outbox: outboxDriver,
    workflows: { ...workflowsDriver, ports: { ...atomicBatchAdminPorts({} as AdminWorkflowPorts), bind: () => ({ ...plannedPorts().workflows, instanceRetention: workflowStoreProxy as never }) } },
    temporal: { ports: temporalRefused, store: lazy(() => new DrizzleD1TemporalHistoryStore(fixture.db as never)) as never, reset: async () => { for (const table of ["framework_temporal_snapshots", "framework_temporal_revisions", "framework_temporal_heads"]) await run(`DELETE FROM ${table}`) } },
    sequence: { ports: sequenceRefused, seed: async (periods) => { await run("DELETE FROM framework_sequences"); for (const period of periods) await run("INSERT INTO framework_sequences(scope_id, name, period, value) VALUES ('s', 'invoice', ?, 1)", period) } },
    rows: async (table) => Number((await all<{ n: number }>(`SELECT count(*) AS n FROM ${tableNames[table]}`))[0]!.n),
    seedOrphanProgress: async () => { for (const id of ["ghost-1", "ghost-2", "ghost-3"]) await run("INSERT INTO job_progress(job_id, attempt, sequence, updated_at_ms) VALUES (?, 1, 1, 0)", id) },
    ageWorkflows: async (days) => { await run("UPDATE framework_workflow_signals SET closed_at_ms = closed_at_ms - ? WHERE closed_at_ms IS NOT NULL", days * 86_400_000); await run("UPDATE framework_workflows SET updated_at_ms = updated_at_ms - ? WHERE id <> 'live'", days * 86_400_000) },
    unsupported: ["jobs.prune-progress", "workflows.prune-signals", "workflows.prune-instances", "temporal.prune", "sequence.prune"],
  })
  defineAdminAtomicityScenarios({ label: "d1", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
  defineAdminConcurrencyScenarios({ label: "d1", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })

  // Ports that neither join a transaction nor plan their changes serve reads and refuse every change.
  const staticJobs = { label: "d1 static ports", store: jobStoreProxy, ports: staticAdminPorts({ store: jobStoreProxy, admin: jobStoreProxy, retention: jobStoreProxy }), reset: jobsReset }
  const staticWorkflows = { label: "d1 static ports", store: workflowStoreProxy, ports: staticAdminPorts({ store: workflowStoreProxy, admin: workflowStoreProxy }), reset: workflowsReset }
  const staticOutbox = { label: "d1 static ports", store: outboxStoreProxy, ports: staticAdminPorts({ store: outboxStoreProxy, admin: outboxStoreProxy, retention: outboxStoreProxy }), reset: outboxReset }
  defineAdminAtomicityScenarios({ label: "d1 static ports", jobs: staticJobs, workflows: staticWorkflows, outbox: staticOutbox })

  describe("what the batch path does not cover, and what it adds", () => {
    const TENANT = { kind: "tenant", tenantId: "t1" } as const
    const requester = requesterOf("t1")
    const mine = () => adminHarness({ jobs: jobsDriver.ports, workflows: workflowsDriver.ports, outbox: outboxDriver.ports }, { scope: TENANT, env })
    const enqueue = () => jobStoreProxy.enqueue({ requester, job: { executionScope: executionScopeOf("t1"), jobType: "admin.d1", jobVersion: 1, payload: { n: 1 }, runAt: new Date(0), maxAttempts: 3 } })
    const failedJob = async () => {
      const job = await enqueue()
      const claimed = (await jobStoreProxy.claimDue({ limit: 50, workerId: "w1", leaseDurationMs: 3_600_000, requester, now: new Date() })).find((entry) => entry.id === job.id)!
      const started = (await jobStoreProxy.start!({ jobId: claimed.id, fence: claimed.fence! })).job!
      await jobStoreProxy.markFailed({ jobId: started.id, fence: started.fence!, attempt: started.currentAttempt, error: "boom", status: "failed" })
      return started
    }

    it("refuses the actions whose condition a batch cannot guard, naming the action, and touches nothing", async () => {
      await jobsReset(); await workflowsReset(); await outboxReset()
      await workflowStoreProxy.start({ id: "wf-live", workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: {} })
      const harness = mine()
      for (const action of [
        { action: "workflows.cancel", instanceId: "wf-live", confirm: true },
        { action: "jobs.prune-progress", confirm: true },
        { action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true },
        { action: "outbox.prune-table", olderThanMs: 86_400_000, confirm: true },
      ]) await expect(harness.run(action)).rejects.toThrow(new RegExp(`plan no atomic batch for ${action.action.replace(".", "\\.")}, so it could not commit atomically with its audit record; it is refused`))
      expect((await workflowStoreProxy.get("wf-live"))!.status).toBe("pending")
      expect(await env.auditRows("admin.workflows.cancel")).toBe(0)
    })

    it("constrains the batch by the authorization plan: a plan that does not list a column as writable, or whose predicate excludes the row, changes nothing", async () => {
      await jobsReset()
      const job = await failedJob()
      const plan = (writableFields: string[], mandatoryResourcePredicate?: ReturnType<typeof Predicate.eq>): AdminAuthorizer => ({ action, operation }) => (isDestructiveAdminAction(action)
        ? { allowed: true, plan: createAuthorizedExecutionPlan({
          identity: operation.request!.identity, scope: operation.request!.scope, action: "admin", operationKind: "mutation", readableFields: new Set(["applied", "reason", "status"]), writableFields: new Set(writableFields),
          obligations: [], dynamicFacts: [], policy: { key: "test", version: 1, digest: "test" }, ...(mandatoryResourcePredicate === undefined ? {} : { mandatoryResourcePredicate }),
        }) }
        : { allowed: true })
      const retry = { action: "jobs.retry", jobId: job.id, confirm: true }
      const harness = (authorize: AdminAuthorizer) => adminHarness({ jobs: jobsDriver.ports }, { scope: TENANT, env, authorize })
      await expect(harness(plan([])).run(retry)).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(harness(plan([...D1_ADMIN_WRITABLE_FIELDS].filter((field) => field !== "claimToken"))).run(retry)).rejects.toMatchObject({ code: "FORBIDDEN" })
      // The plan's row predicate is added to the compare-and-set: it matches no row, the batch aborts every time, and nothing is written.
      await expect(harness(plan([...D1_ADMIN_WRITABLE_FIELDS], Predicate.eq("tenantId", "t2"))).run(retry)).rejects.toMatchObject({ code: "CONFLICT" })
      expect((await jobStoreProxy.getById({ id: job.id, requester }))?.status).toBe("failed")
      expect(await env.auditRows("admin.jobs.retry")).toBe(0)
      expect(await harness(plan([...D1_ADMIN_WRITABLE_FIELDS], Predicate.eq("tenantId", "t1"))).run(retry)).toEqual({ applied: true })
    })

    it("cancels a job a worker claimed after the operator read it only against the job as it now is: the lease needs force", async () => {
      await jobsReset()
      const job = await enqueue()
      // Another worker claims the job between the operator's read and the batch.
      const claimIt = async () => { await jobStoreProxy.claimDue({ limit: 10, workerId: "w9", leaseDurationMs: 3_600_000, requester, now: new Date() }) }
      const reads = jobsDriver.ports
      const store = interleave(reads.bind(undefined as never).store, "getById", "after", claimIt)
      const racing = { ...reads, bind: (p: never) => ({ ...reads.bind(p), store }) } as typeof reads
      const harness = adminHarness({ jobs: racing }, { scope: TENANT, env })
      await expect(harness.run({ action: "jobs.cancel", jobId: job.id, confirm: true })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("held by worker") })
      expect((await jobStoreProxy.getById({ id: job.id, requester }))).toMatchObject({ status: "running", leaseOwner: "w9" })
      expect(await env.auditRows("admin.jobs.cancel")).toBe(0)
      // With force the operator decided against the live lease, and the owner is fenced out exactly as on a transaction.
      const claimed = (await jobStoreProxy.getById({ id: job.id, requester }))!
      expect(await mine().run({ action: "jobs.cancel", jobId: job.id, confirm: true, force: true })).toEqual({ applied: true })
      expect((await jobStoreProxy.markSucceeded({ jobId: job.id, fence: claimed.fence!, attempt: claimed.currentAttempt })).applied).toBe(false)
      expect(await jobStoreProxy.getById({ id: job.id, requester })).toMatchObject({ status: "cancelled", leaseOwner: null, claimToken: null })
    })

    it("writes the cancellation's execution-history row with the cancellation, and removes a pruned job's history with it", async () => {
      await jobsReset()
      const job = await enqueue()
      expect(await mine().run({ action: "jobs.cancel", jobId: job.id, confirm: true, reason: "operator" })).toEqual({ applied: true })
      expect(await all("SELECT worker_id, status, error_message FROM job_executions WHERE job_id = ?", job.id)).toEqual([{ worker_id: "cancellation", status: "cancelled", error_message: "operator" }])
      await ageFinishedJobs(3)
      expect(await mine().run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true })).toMatchObject({ target: "jobs", deleted: 1, batches: 1, moreRemaining: false, stoppedBy: "drained" })
      expect(await all("SELECT id FROM job_executions WHERE job_id = ?", job.id)).toEqual([])
      expect(await all("SELECT id FROM jobs WHERE id = ?", job.id)).toEqual([])
    })

    it("bounds a prune by what one batch holds, reports that more remains, and finishes with the next run", async () => {
      await jobsReset()
      for (let index = 0; index < 60; index += 1) {
        await run("INSERT INTO jobs (id, job_type, job_version, tenant_id, scope, payload, status, priority, attempts, max_attempts, run_at, idempotency_scope, fingerprint, created_at, completed_at) VALUES (?, 'x', 1, 't1', 'tenant', '{}', 'succeeded', 0, 1, 3, 0, 'k', 'f', 0, 0)", `job-${String(index).padStart(3, "0")}`)
      }
      const first = await mine().run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true, limit: 1000 }) as { deleted: number; moreRemaining: boolean; stoppedBy: string }
      // 100 statements per batch: one audit insert, and a delete with its guard per row.
      expect(first).toMatchObject({ deleted: 49, moreRemaining: true, stoppedBy: "batches" })
      expect(await mine().run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true, limit: 1000 })).toMatchObject({ deleted: 11, moreRemaining: false, stoppedBy: "drained" })
      expect(await all("SELECT id FROM jobs")).toEqual([])
      expect(await env.auditRows("admin.jobs.prune")).toBe(2)
    })

    it("aborts an outbox prune whose record changed after it was read, and then prunes what is still prunable", async () => {
      await outboxReset()
      for (const cell of [0, 1]) await outboxStoreProxy.append(outboxRecordFor(cell))
      await run("UPDATE framework_outbox_delivery_records SET record = json_set(record, '$.state', 'published', '$.publishedAt', '2000-01-01T00:00:00.000Z')")
      const bump = () => run("UPDATE framework_outbox_delivery_records SET revision = revision + 1 WHERE record_key = ?", encodeKey(OUTBOX_KEYS[0]!))
      const batch = interleave(outboxDriver.ports.bind(undefined as never).batch!, "prune", "after", bump)
      const racing = { ...outboxDriver.ports, bind: (p: never) => ({ ...outboxDriver.ports.bind(p), batch }) } as typeof outboxDriver.ports
      const harness = adminHarness({ outbox: racing }, { scope: { kind: "platform", platformKey: "default" }, env })
      // The first attempt's batch is aborted whole; the second plans again from the new revision and deletes both.
      expect(await harness.run({ action: "outbox.prune", publishedTtlMs: 86_400_000, confirm: true })).toMatchObject({ target: "outbox", deleted: 2 })
      expect(await all("SELECT record_key FROM framework_outbox_delivery_records")).toEqual([])
      expect(await env.auditRows("admin.outbox.prune")).toBe(1)
    })
  })
})
