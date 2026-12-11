import { beforeEach, describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError, encodeExecutionScopeId } from "@xonava/core/domain"
import { outboxClaimFence, type OutboxDeliveryKey, type OutboxDeliveryRecord } from "@xonava/core/events"
import { createWorkflowFailure, createWorkflowRegistry, defineWorkflow, failCompensation, planWorkflowMigration, type WorkflowInstance, type WorkflowMigrationPlan } from "@xonava/core/workflow"
import { testAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import { D1AtomicRecordBackend, DrizzleD1WorkflowStore, createDrizzleD1OutboxStore } from "@xonava/adapters/drizzle-d1"
import { createFakeD1, type FakeD1 } from "../../__tests__/support/fakeD1"
import { applyFrameworkMigrations, jobStore, newJob, requester, setup } from "./sqliteFixture"

const tenantRequester = (tenantId: string) => ({ scope: "tenant", tenantId, actorId: "u" }) as never
const tenantJob = (tenantId: string, jobType = "dx") => newJob({ executionScope: { kind: "tenant", tenantId }, jobType })

describe("D1 job store admin port on a real SQLite engine", () => {
  it("lists newest first inside the requester's scope, with filters and a cursor", async () => {
    const { db } = await setup()
    const store = jobStore(db)
    const mine = [await store.enqueue({ job: tenantJob("t1"), requester: tenantRequester("t1") }), await store.enqueue({ job: tenantJob("t1"), requester: tenantRequester("t1") }), await store.enqueue({ job: tenantJob("t1", "other"), requester: tenantRequester("t1") })]
    await store.enqueue({ job: tenantJob("t2"), requester: tenantRequester("t2") }); await store.enqueue({ job: newJob(), requester })
    const first = await store.list({ requester: tenantRequester("t1"), limit: 2 })
    expect(first.jobs.map((job) => job.id)).toEqual([mine[2]!.id, mine[1]!.id].sort().reverse())
    expect(first.nextCursor).toBe(first.jobs[1]!.id)
    const second = await store.list({ requester: tenantRequester("t1"), limit: 2, cursor: first.nextCursor! })
    expect(second.jobs).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect((await store.list({ requester: tenantRequester("t1"), jobType: "other" })).jobs).toHaveLength(1)
    expect((await store.list({ requester: tenantRequester("t1"), status: "failed" })).jobs).toEqual([])
    expect((await store.list({ requester })).jobs).toHaveLength(1)
    await expect(store.list({ requester, limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("requeues only failed and dead-lettered jobs of the requester's scope", async () => {
    const { db } = await setup()
    const store = jobStore(db)
    const failed = await store.enqueue({ job: tenantJob("t1"), requester: tenantRequester("t1") })
    const [reserved] = await store.claimDue({ workerId: "w1", leaseDurationMs: 60_000, limit: 1, requester: tenantRequester("t1") } as never)
    const started = (await store.start!({ jobId: reserved!.id, fence: reserved!.fence! })).job!
    await store.markFailed({ jobId: started.id, fence: started.fence!, attempt: started.currentAttempt, error: "boom", status: "failed" })
    const pending = await store.enqueue({ job: tenantJob("t1"), requester: tenantRequester("t1") })
    expect(await store.requeue({ jobId: pending.id, requester: tenantRequester("t1") })).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(await store.requeue({ jobId: failed.id, requester: tenantRequester("t2") })).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(await store.requeue({ jobId: failed.id, requester: tenantRequester("t1") })).toEqual({ applied: true })
    expect(await store.getById({ id: failed.id, requester: tenantRequester("t1") })).toMatchObject({ status: "pending", attemptsCompleted: 0, currentAttempt: 0, leaseOwner: null, claimToken: null, completedAt: null, lastError: "boom" })
    expect(await store.requeue({ jobId: failed.id, requester: tenantRequester("t1") })).toEqual({ applied: false, reason: "INVALID_STATE" })
  })
})

describe("D1 workflow store admin port", () => {
  let d1: FakeD1
  beforeEach(() => { d1 = createFakeD1([]); applyFrameworkMigrations(d1) })
  const store = () => new DrizzleD1WorkflowStore(d1 as never)
  const TENANT = { kind: "tenant", tenantId: "t1" } as never
  const start = (id: string, scope: unknown = TENANT, workflowType = "order") => store().start({ id, workflowType, workflowVersion: 1, executionScope: scope as never, initialStep: "pay", variables: { n: 1 } })

  async function compensationFailed(id: string): Promise<WorkflowInstance> {
    await start(id)
    const [claim] = await store().claimDue({ workerId: "w1", limit: 10, leaseDurationMs: 60_000 })
    const now = new Date()
    const next = failCompensation({ ...claim!.instance, status: "compensating", compensationStack: ["undo"] }, createWorkflowFailure({ code: "UNDO_FAILED", message: "no", step: "undo", phase: "compensate", attempt: 2, at: now }), now)
    expect(await store().commit({ instanceId: id, revision: claim!.instance.revision, fence: claim!.fence }, next)).toBe(true)
    return next
  }

  it("lists by id with status, type and exact scope filters and a cursor", async () => {
    for (const id of ["a", "b", "c"]) await start(id)
    await start("d", TENANT, "refund"); await start("e", { kind: "tenant", tenantId: "t2" }); await start("f", { kind: "platform", platformKey: "p" })
    const first = await store().list({ scope: TENANT, limit: 3 })
    expect(first.instances.map((instance) => instance.id)).toEqual(["a", "b", "c"])
    expect(first.nextCursor).toBe("c")
    expect((await store().list({ scope: TENANT, limit: 3, cursor: "c" })).instances.map((instance) => instance.id)).toEqual(["d"])
    expect((await store().list({ workflowType: "refund" })).instances.map((instance) => instance.id)).toEqual(["d"])
    expect((await store().list({ scope: { kind: "platform", platformKey: "p" } })).instances.map((instance) => instance.id)).toEqual(["f"])
    expect((await store().list({ scope: { kind: "platform", platformKey: "other" } })).instances).toEqual([])
    expect((await store().list({ status: "pending" })).instances).toHaveLength(6)
    expect((await store().list({ status: "failed" })).instances).toEqual([])
    expect((await store().list({})).nextCursor).toBeNull()
  })

  it("reopens compensation once and refuses every other state", async () => {
    const failed = await compensationFailed("wf1")
    await start("live")
    expect(await store().reopenCompensation("wf1", new Date())).toBe(true)
    expect(await store().get("wf1")).toMatchObject({ status: "compensating", stepAttempt: 0, outcome: null, wakeAt: null, leaseOwner: null, revision: failed.revision + 1, compensationStack: ["undo"] })
    expect((await store().get("wf1"))!.failure).toMatchObject({ code: "UNDO_FAILED" })
    expect(await store().reopenCompensation("wf1")).toBe(false)
    expect(await store().reopenCompensation("live")).toBe(false)
    expect(await store().reopenCompensation("missing")).toBe(false)
  })

  it("loses to a concurrent change of the row it read", async () => {
    await compensationFailed("wf2")
    d1.sqlite.exec("UPDATE framework_workflows SET revision = revision + 1 WHERE id = 'wf2'")
    const racing = store()
    const original = racing.get.bind(racing)
    racing.get = async (id: string) => { const found = await original(id); d1.sqlite.exec("UPDATE framework_workflows SET revision = revision + 1 WHERE id = 'wf2'"); return found }
    expect(await racing.reopenCompensation("wf2")).toBe(false)
    expect((await store().get("wf2"))!.status).toBe("compensation_failed")
  })
})

describe("D1 workflow store version migration on a real SQLite engine", () => {
  let d1: FakeD1
  beforeEach(() => { d1 = createFakeD1([]); applyFrameworkMigrations(d1); d1.sqlite.exec("ALTER TABLE framework_workflows ADD COLUMN authority TEXT") })
  const store = () => new DrizzleD1WorkflowStore(d1 as never)
  const TENANT = { kind: "tenant", tenantId: "t1" } as const
  const registry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => ({ ...(value as object), v2: true }) }])
  for (const version of [1, 2]) registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
  const start = (id: string) => store().start({ id, workflowType: "order", workflowVersion: 1, executionScope: TENANT, initialStep: "pay", variables: { n: 1 }, authority: testAuthority(TENANT) })
  const planFor = async (id: string): Promise<WorkflowMigrationPlan> => planWorkflowMigration({ instance: (await store().get(id))!, registry, toVersion: 2 })

  it("moves a pending instance once: version, variables and revision change and no lease remains", async () => {
    const started = await start("wf1")
    const plan = await planFor("wf1")
    expect(await store().migrateVersion(plan)).toBe(true)
    expect(await store().get("wf1")).toMatchObject({ workflowVersion: 2, variables: { n: 1, v2: true }, revision: started.revision + 1, status: "pending", leaseOwner: null, currentStep: "pay" })
    expect(await store().migrateVersion(plan)).toBe(false)
  })

  it("pre-existing rows are pinned to their stored workflow_version: a row written before this release migrates from that version", async () => {
    d1.sqlite.exec("INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,created_at_ms,updated_at_ms) VALUES ('old','order',1,'{\"kind\":\"tenant\",\"tenantId\":\"t1\"}','waiting','pay','{\"n\":9}',1,1)")
    const row = (await store().get("old"))!
    expect(row.workflowVersion).toBe(1)
    const plan = planWorkflowMigration({ instance: { ...row, authority: testAuthority(TENANT) }, registry, toVersion: 2 })
    expect(await store().migrateVersion(plan)).toBe(true)
    expect(await store().get("old")).toMatchObject({ workflowVersion: 2, variables: { n: 9, v2: true } })
  })

  it("is refused for a forged plan", async () => {
    await start("wf2")
    const plan = await planFor("wf2")
    for (const forged of [{ ...plan }, JSON.parse(JSON.stringify(plan)), { ...plan, variables: { stolen: true } }]) await expect(store().migrateVersion(forged as never)).rejects.toThrow(/issued by planWorkflowMigration/)
    expect(await store().get("wf2")).toMatchObject({ workflowVersion: 1, variables: { n: 1 } })
  })

  it("loses to a claim, a commit or a cancel that moved the revision after the plan was read", async () => {
    await start("claimed")
    const stale = await planFor("claimed")
    const [claim] = await store().claimDue({ workerId: "w1", limit: 5, leaseDurationMs: 60_000 })
    expect(claim!.instance.id).toBe("claimed")
    expect(await store().migrateVersion(stale)).toBe(false)
    // Even a plan read after the claim is refused while the lease is live.
    expect(await store().migrateVersion(await planFor("claimed"))).toBe(false)
    expect(await store().get("claimed")).toMatchObject({ workflowVersion: 1, leaseOwner: "w1" })
    await start("cancelled")
    const before = await planFor("cancelled")
    expect(await store().cancel("cancelled")).toBe(true)
    expect(await store().migrateVersion(before)).toBe(false)
  })

  it("fences out a worker whose lease lapsed: its commit fails after the migration", async () => {
    await start("lapsed")
    const [claim] = await store().claimDue({ workerId: "w1", limit: 5, leaseDurationMs: 60_000 })
    d1.sqlite.exec("UPDATE framework_workflows SET lease_expires_at_ms = 1 WHERE id = 'lapsed'")
    expect(await store().migrateVersion(await planFor("lapsed"))).toBe(true)
    expect(await store().commit({ instanceId: "lapsed", revision: claim!.instance.revision, fence: claim!.fence }, { ...claim!.instance, status: "succeeded", outcome: "succeeded" })).toBe(false)
    expect(await store().get("lapsed")).toMatchObject({ workflowVersion: 2, status: "pending" })
  })

  it("is refused for terminal and compensating instances and for another version or type than the plan read", async () => {
    for (const status of ["succeeded", "failed", "cancelled", "compensation_failed", "compensating"]) {
      await start(`s-${status}`)
      const plan = await planFor(`s-${status}`)
      d1.sqlite.exec(`UPDATE framework_workflows SET status='${status}' WHERE id='s-${status}'`)
      expect(await store().migrateVersion(plan), status).toBe(false)
    }
    await start("moved")
    const plan = await planFor("moved")
    d1.sqlite.exec("UPDATE framework_workflows SET workflow_version=3 WHERE id='moved'")
    expect(await store().migrateVersion(plan)).toBe(false)
    await start("typed")
    const typed = await planFor("typed")
    d1.sqlite.exec("UPDATE framework_workflows SET workflow_type='refund' WHERE id='typed'")
    expect(await store().migrateVersion(typed)).toBe(false)
  })
})

describe("D1 outbox store admin port", () => {
  let d1: FakeD1
  beforeEach(() => { d1 = createFakeD1(["CREATE TABLE outbox_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)"]) })
  const SCOPE_A = encodeExecutionScopeId({ kind: "application", applicationKey: "a" })
  const SCOPE_B = encodeExecutionScopeId({ kind: "application", applicationKey: "b" })
  const backend = () => new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: d1 as never, table: "outbox_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })
  const store = () => createDrizzleD1OutboxStore(backend())
  const record = (messageId: string, scopeId: typeof SCOPE_A): OutboxDeliveryRecord => ({ envelope: { messageId, eventType: "order.placed", payloadVersion: 1, payload: { n: 1 } } as never, scopeId, idempotencyKey: `k-${messageId}`, state: "pending", attempt: 0, claim: null }) as unknown as OutboxDeliveryRecord
  async function deadLetter(messageId: string, scopeId: typeof SCOPE_A) {
    const key = { messageId, scopeId }
    await store().append(record(messageId, scopeId))
    const claimed = await store().claim(key, "w1", 60_000)
    await store().recordFailure(key, outboxClaimFence(claimed!)!, "BROKER_DOWN", 0, 1)
  }

  it("lists by key with state and scope filters, pages by cursor and skips placeholder rows", async () => {
    await deadLetter("o1", SCOPE_A); await deadLetter("o2", SCOPE_A); await store().append(record("o3", SCOPE_A)); await deadLetter("o1", SCOPE_B)
    d1.sqlite.exec("INSERT INTO outbox_records (record_key, record, revision) VALUES ('zz:ghost', 'null', 0)")
    expect((await store().list({})).records).toHaveLength(4)
    expect((await store().list({ state: "dead_lettered", scopeId: SCOPE_A })).records.map((entry) => entry.envelope.messageId)).toEqual(["o1", "o2"])
    expect((await store().list({ scopeId: SCOPE_B })).records).toHaveLength(1)
    const first = await store().list({ limit: 3 })
    expect(first.records).toHaveLength(3)
    const second = await store().list({ limit: 3, cursor: first.nextCursor! })
    expect(second.records).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    await expect(store().list({ limit: 201 })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("requeues a dead-lettered delivery and refuses a pending or unknown one", async () => {
    await deadLetter("o1", SCOPE_A); await store().append(record("o2", SCOPE_A))
    expect(await store().requeue({ messageId: "o1", scopeId: SCOPE_A })).toMatchObject({ state: "pending", attempt: 0, claim: null })
    expect(await store().get({ messageId: "o1", scopeId: SCOPE_A })).toMatchObject({ state: "pending" })
    await expect(store().requeue({ messageId: "o2", scopeId: SCOPE_A })).rejects.toBeInstanceOf(ConflictError)
    await expect(store().requeue({ messageId: "ghost", scopeId: SCOPE_A })).rejects.toBeInstanceOf(ConflictError)
  })

  it("a backend without list refuses to list", async () => {
    const noList = { transactional: false, transact: backend().transact.bind(backend()), read: backend().read.bind(backend()) }
    await expect(createDrizzleD1OutboxStore(noList as never).list({})).rejects.toBeInstanceOf(ConfigurationError)
  })
})
