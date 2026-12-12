import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import { createWorkflowRegistry, defineWorkflow, planWorkflowMigration, type WorkflowInstance } from "@xonava/core/workflow"
import { testAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import { DrizzleMySqlJobStore } from "../drizzleJobStore"
import { DrizzleMySqlWorkflowStore } from "../drizzleWorkflowStore"
import { MySqlAtomicRecordBackend, createMySqlOutboxStore } from "../mysqlAtomicBackends"
import { createScriptedMySqlPool } from "../../__tests__/support/scriptedPool"

/** The stores quote table names; the assertions are about the statement, so compare without the quotes. */
const sql = (call: { sql: string } | undefined) => (call?.sql ?? "").replaceAll("`", "")
const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const system = { scope: "system" } as never
const tenant = (tenantId: string) => ({ scope: "tenant", tenantId, actorId: "u" }) as never
const jobRow = (id: string) => ({
  id, job_type: "mail", job_version: 1, tenant_id: null, scope: "system", scope_key: null, payload: '{"a":1}', status: "failed", priority: 0, attempt: 1, max_attempts: 3,
  run_at: RUN_AT, next_attempt_at: null, worker_id: null, lease_expires_at: null, claim_token: null, idempotency_key: null, fingerprint: "v1:abc", correlation_id: null,
  last_error: "boom", result_payload: null, metadata: null, partition_key: null, created_at: RUN_AT, started_at: null, completed_at: RUN_AT,
})

describe("MySQL job store admin port statements", () => {
  it("lists newest first inside the scope with filters and fetches one extra row", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => [jobRow("j3"), jobRow("j2"), jobRow("j1")])
    const page = await new DrizzleMySqlJobStore(pool as never).list({ requester: tenant("t1"), status: "failed", jobType: "mail", cursor: "j9", limit: 2 })
    expect(page.jobs.map((job) => job.id)).toEqual(["j3", "j2"])
    expect(page.nextCursor).toBe("j2")
    expect(sql(calls[0])).toBe("SELECT * FROM jobs WHERE scope=? AND tenant_id=? AND status=? AND job_type=? AND id<? ORDER BY id DESC LIMIT ?")
    expect(calls[0]!.params).toEqual(["tenant", "t1", "failed", "mail", "j9", 3])
  })

  it("lists with only the scope condition and the default page size, and validates the page", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => [])
    const store = new DrizzleMySqlJobStore(pool as never)
    expect(await store.list({ requester: system })).toEqual({ jobs: [], nextCursor: null })
    expect(sql(calls[0])).toBe("SELECT * FROM jobs WHERE scope=? AND tenant_id IS NULL ORDER BY id DESC LIMIT ?")
    expect(calls[0]!.params).toEqual(["system", 51])
    await expect(store.list({ requester: system, limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("requeues with one guarded update that resets the attempt and clears the lease", async () => {
    const applied = createScriptedMySqlPool(() => ({ affectedRows: 1 }))
    expect(await new DrizzleMySqlJobStore(applied.pool as never).requeue({ jobId: "j1", requester: tenant("t1") })).toEqual({ applied: true })
    expect(sql(applied.calls[0])).toBe("UPDATE jobs SET status='pending',attempt=0,next_attempt_at=UTC_TIMESTAMP(3),started_at=NULL,completed_at=NULL,result_payload=NULL,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=? AND scope=? AND tenant_id=? AND status IN ('failed','dead_letter')")
    expect(applied.calls[0]!.params).toEqual(["j1", "tenant", "t1"])
    const refused = createScriptedMySqlPool(() => ({ affectedRows: 0 }))
    expect(await new DrizzleMySqlJobStore(refused.pool as never).requeue({ jobId: "j1", requester: system })).toEqual({ applied: false, reason: "INVALID_STATE" })
  })
})

const scope = { kind: "tenant", tenantId: "t1" }
const workflowRow = (overrides: Record<string, unknown> = {}) => ({
  id: "wf1", workflow_type: "order", workflow_version: 1, execution_scope: JSON.stringify(scope), status: "compensation_failed", current_step: "pay", variables: '{"n":1}', step_attempt: 3, compensation_stack: '["undo"]',
  waiting_signal: null, wake_at: null, outcome: "failed", revision: 4, resume_signal_id: null,
  failure: JSON.stringify({ code: "UNDO_FAILED", message: "m", step: "undo", phase: "compensate", attempt: 3, at: RUN_AT.toISOString() }),
  lease_owner: null, claim_token: null, lease_expires_at: null, created_at: RUN_AT, updated_at: RUN_AT, ...overrides,
})


const migrationRegistry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => ({ ...(value as object), v2: true }) }])
for (const version of [1, 2]) migrationRegistry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
const migrationPlan = () => planWorkflowMigration({ instance: { ...({ id: "wf1", workflowType: "order", workflowVersion: 1, executionScope: { kind: "tenant", tenantId: "t1" }, status: "waiting", currentStep: "pay", variables: { n: 1 }, stepAttempt: 0, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 4, leaseOwner: null, claimToken: null, leaseExpiresAt: null, createdAt: RUN_AT, updatedAt: RUN_AT } as unknown as WorkflowInstance), authority: testAuthority({ kind: "tenant", tenantId: "t1" }) }, registry: migrationRegistry, toVersion: 2 })

describe("MySQL workflow store version migration statement", () => {
  it("is one compare-and-set on the revision, version, type and status read, with the lease free by the database clock", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => ({ affectedRows: 1 }))
    expect(await new DrizzleMySqlWorkflowStore(pool as never).migrateVersion(migrationPlan())).toBe(true)
    expect(calls).toHaveLength(1)
    expect(sql(calls[0])).toBe("UPDATE workflows SET workflow_version=?,variables=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND workflow_type=? AND workflow_version=? AND revision=? AND status IN (?,?,?) AND (lease_expires_at IS NULL OR lease_expires_at<=UTC_TIMESTAMP(3))")
    expect(calls[0]!.params).toEqual([2, JSON.stringify({ n: 1, v2: true }), "wf1", "order", 1, 4, "pending", "running", "waiting"])
  })
  it("is not applied when no row matched, and fails on a database error", async () => {
    expect(await new DrizzleMySqlWorkflowStore(createScriptedMySqlPool(() => ({ affectedRows: 0 })).pool as never).migrateVersion(migrationPlan())).toBe(false)
    await expect(new DrizzleMySqlWorkflowStore(createScriptedMySqlPool(() => { throw new Error("down") }).pool as never).migrateVersion(migrationPlan())).rejects.toThrow("down")
  })
  it("refuses anything but a core-issued plan before touching the database", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => ({ affectedRows: 1 }))
    const store = new DrizzleMySqlWorkflowStore(pool as never)
    for (const forged of [{ ...migrationPlan() }, JSON.parse(JSON.stringify(migrationPlan())), null, "x"]) await expect(store.migrateVersion(forged as never)).rejects.toThrow(/issued by planWorkflowMigration/)
    expect(calls).toHaveLength(0)
  })
})

describe("MySQL workflow store admin port statements", () => {
  it("lists by id with every filter, the scope compared through its JSON fields, and a cursor", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => [workflowRow({ id: "a" }), workflowRow({ id: "b" })])
    const page = await new DrizzleMySqlWorkflowStore(pool as never).list({ status: "compensation_failed", workflowType: "order", scope: scope as never, cursor: "0", limit: 1 })
    expect(page.instances.map((instance) => instance.id)).toEqual(["a"])
    expect(page.nextCursor).toBe("a")
    expect(sql(calls[0])).toBe("SELECT * FROM workflows WHERE status=? AND workflow_type=? AND JSON_UNQUOTE(JSON_EXTRACT(execution_scope,'$.kind'))=? AND JSON_UNQUOTE(JSON_EXTRACT(execution_scope,'$.tenantId'))=? AND id>? ORDER BY id LIMIT ?")
    expect(calls[0]!.params).toEqual(["compensation_failed", "order", "tenant", "t1", "0", 2])
  })

  it("lists without conditions", async () => {
    const { pool, calls } = createScriptedMySqlPool(() => [])
    expect(await new DrizzleMySqlWorkflowStore(pool as never).list({})).toEqual({ instances: [], nextCursor: null })
    expect(sql(calls[0])).toBe("SELECT * FROM workflows ORDER BY id LIMIT ?")
    expect(calls[0]!.params).toEqual([51])
  })

  it("reopens compensation with a compare-and-set on the status and the revision it read", async () => {
    const { pool, calls } = createScriptedMySqlPool((call) => (call.sql.startsWith("SELECT") ? [workflowRow()] : { affectedRows: 1 }))
    expect(await new DrizzleMySqlWorkflowStore(pool as never).reopenCompensation("wf1", RUN_AT)).toBe(true)
    expect(sql(calls[1])).toBe("UPDATE workflows SET status=?,outcome=?,step_attempt=?,wake_at=?,revision=?,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND status='compensation_failed' AND revision=?")
    expect(calls[1]!.params).toEqual(["compensating", null, 0, null, 5, "wf1", 4])
  })

  it("does not apply when the row is unknown, in another state, or changed since it was read", async () => {
    const missing = createScriptedMySqlPool(() => [])
    expect(await new DrizzleMySqlWorkflowStore(missing.pool as never).reopenCompensation("wf1")).toBe(false)
    const live = createScriptedMySqlPool(() => [workflowRow({ status: "running" })])
    expect(await new DrizzleMySqlWorkflowStore(live.pool as never).reopenCompensation("wf1")).toBe(false)
    expect(live.calls).toHaveLength(1)
    const raced = createScriptedMySqlPool((call) => (call.sql.startsWith("SELECT") ? [workflowRow()] : { affectedRows: 0 }))
    expect(await new DrizzleMySqlWorkflowStore(raced.pool as never).reopenCompensation("wf1")).toBe(false)
    const failing = createScriptedMySqlPool((call) => { if (call.sql.startsWith("SELECT")) return [workflowRow()]; throw new Error("down") })
    await expect(new DrizzleMySqlWorkflowStore(failing.pool as never).reopenCompensation("wf1")).rejects.toThrow("down")
    void ({} as WorkflowInstance)
  })
})

describe("MySQL atomic record backend list", () => {
  it("lists stored records by key with state, scope and cursor conditions, never a placeholder row", async () => {
    const record = { state: "dead_lettered", scopeId: "s", envelope: { messageId: "o1" } }
    const { pool, calls } = createScriptedMySqlPool(() => [{ record_key: "s:o1", record: JSON.stringify(record) }, { record_key: "s:o2", record }])
    const backend = new MySqlAtomicRecordBackend<unknown, unknown>(pool as never, "atomic_records", () => "k")
    expect(await backend.list({ state: "dead_lettered", scopeId: "s", after: "s:a", limit: 5 })).toEqual([{ key: "s:o1", record }, { key: "s:o2", record }])
    expect(sql(calls[0])).toBe("SELECT record_key,record FROM atomic_records WHERE record IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(record,'$.state'))=? AND JSON_UNQUOTE(JSON_EXTRACT(record,'$.scopeId'))=? AND record_key>? ORDER BY record_key LIMIT 5")
    expect(calls[0]!.params).toEqual(["dead_lettered", "s", "s:a"])
    await backend.list({ limit: 2 })
    expect(sql(calls[1])).toBe("SELECT record_key,record FROM atomic_records WHERE record IS NOT NULL ORDER BY record_key LIMIT 2")
    expect(calls[1]!.params).toEqual([])
  })

  it("the outbox store lists through it and requeues through a transaction", async () => {
    const dead = { envelope: { messageId: "o1", eventType: "e", payloadVersion: 1, payload: {} }, scopeId: "s", idempotencyKey: "k", state: "dead_lettered", attempt: 3, claim: null, lastFailure: { code: "X", occurredAt: RUN_AT.toISOString() } }
    const { pool, calls } = createScriptedMySqlPool((call) => {
      if (call.sql.includes("SELECT record_key")) return [{ record_key: "s:o1", record: JSON.stringify(dead) }]
      if (call.sql.includes("FOR UPDATE")) return [{ record: JSON.stringify(dead) }]
      if (call.sql.includes("UTC_TIMESTAMP")) return [{ now: RUN_AT.getTime() }]
      return { affectedRows: 1 }
    })
    const store = createMySqlOutboxStore(pool as never)
    const page = await store.list({ state: "dead_lettered" })
    expect(page.records).toEqual([dead])
    expect(page.nextCursor).toBeNull()
    expect(await store.requeue({ messageId: "o1", scopeId: "s" as never })).toMatchObject({ state: "pending", attempt: 0 })
    const update = calls.find((call) => sql(call).startsWith("UPDATE atomic_records"))!
    expect(JSON.parse(update.params[0] as string)).toMatchObject({ state: "pending", attempt: 0, claim: null })
    await expect(createMySqlOutboxStore(createScriptedMySqlPool((call) => (call.sql.includes("FOR UPDATE") ? [{ record: null }] : [{ now: 0 }])).pool as never).requeue({ messageId: "x", scopeId: "s" as never })).rejects.toBeInstanceOf(ConflictError)
  })
})
