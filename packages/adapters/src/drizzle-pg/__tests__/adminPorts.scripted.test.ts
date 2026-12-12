import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import { createWorkflowRegistry, defineWorkflow, planWorkflowMigration, type WorkflowInstance } from "@xonava/core/workflow"
import { testAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import { DrizzlePgWorkflowStore } from "../drizzleWorkflowStore"
import { PgAtomicRecordBackend } from "../pgAtomicRecordBackend"
import { createDrizzlePgOutboxStore } from "../drizzleInboxStore"
import { createScriptedPgPool } from "../../__tests__/support/scriptedPool"

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const squash = (sql: string) => sql.replace(/\s+/g, " ").trim()
const scope = { kind: "tenant", tenantId: "t1" }
const workflowRow = (overrides: Record<string, unknown> = {}) => ({
  id: "wf1", workflow_type: "order", workflow_version: 1, execution_scope: scope, status: "compensation_failed", current_step: "pay", variables: { n: 1 }, step_attempt: 3, compensation_stack: ["undo"],
  waiting_signal: null, wake_at: null, outcome: "failed", revision: 4, resume_signal_id: null,
  failure: { code: "UNDO_FAILED", message: "m", step: "undo", phase: "compensate", attempt: 3, at: RUN_AT.toISOString() },
  lease_owner: null, claim_token: null, lease_expires_at: null, created_at: RUN_AT, updated_at: RUN_AT, ...overrides,
})


const migrationRegistry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => ({ ...(value as object), v2: true }) }])
for (const version of [1, 2]) migrationRegistry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
const migrationPlan = () => planWorkflowMigration({ instance: { ...({ id: "wf1", workflowType: "order", workflowVersion: 1, executionScope: scope, status: "waiting", currentStep: "pay", variables: { n: 1 }, stepAttempt: 0, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 4, leaseOwner: null, claimToken: null, leaseExpiresAt: null, createdAt: RUN_AT, updatedAt: RUN_AT } as unknown as WorkflowInstance), authority: testAuthority({ kind: "tenant", tenantId: "t1" }) }, registry: migrationRegistry, toVersion: 2 })

describe("PostgreSQL workflow store version migration statement", () => {
  it("is one compare-and-set on the revision, version, type and status read, with the lease free by the database clock", async () => {
    const scripted = createScriptedPgPool(() => ({ rows: [], rowCount: 1 }))
    expect(await new DrizzlePgWorkflowStore(scripted.pool).migrateVersion(migrationPlan())).toBe(true)
    expect(scripted.calls).toHaveLength(1)
    expect(squash(scripted.calls[0]!.sql)).toBe("UPDATE public.workflows SET workflow_version=$1,variables=$2,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$3 AND workflow_type=$4 AND workflow_version=$5 AND revision=$6 AND status IN ($7,$8,$9) AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp())")
    expect(scripted.calls[0]!.params).toEqual([2, JSON.stringify({ n: 1, v2: true }), "wf1", "order", 1, 4, "pending", "running", "waiting"])
  })
  it("is not applied when no row matched, and fails on a database error", async () => {
    expect(await new DrizzlePgWorkflowStore(createScriptedPgPool(() => ({ rows: [], rowCount: 0 })).pool).migrateVersion(migrationPlan())).toBe(false)
    await expect(new DrizzlePgWorkflowStore(createScriptedPgPool(() => { throw new Error("down") }).pool).migrateVersion(migrationPlan())).rejects.toThrow("down")
  })
  it("refuses anything but a core-issued plan before touching the database", async () => {
    const scripted = createScriptedPgPool(() => ({ rows: [], rowCount: 1 }))
    const store = new DrizzlePgWorkflowStore(scripted.pool)
    for (const forged of [{ ...migrationPlan() }, JSON.parse(JSON.stringify(migrationPlan())), null, "x"]) await expect(store.migrateVersion(forged as never)).rejects.toThrow(/issued by planWorkflowMigration/)
    expect(scripted.calls).toHaveLength(0)
  })
})

describe("PostgreSQL workflow store admin port statements", () => {
  it("lists by id with every filter, the scope compared through its JSON fields, and a cursor", async () => {
    const scripted = createScriptedPgPool(() => [workflowRow({ id: "a" }), workflowRow({ id: "b" })])
    const page = await new DrizzlePgWorkflowStore(scripted.pool, { schema: "app" }).list({ status: "compensation_failed", workflowType: "order", scope: scope as never, cursor: "0", limit: 1 })
    expect(page.instances.map((instance) => instance.id)).toEqual(["a"])
    expect(page.nextCursor).toBe("a")
    expect(squash(scripted.calls[0]!.sql)).toBe("SELECT * FROM app.workflows WHERE status=$1 AND workflow_type=$2 AND execution_scope->>'kind'=$3 AND execution_scope->>'tenantId'=$4 AND id>$5 ORDER BY id LIMIT $6")
    expect(scripted.calls[0]!.params).toEqual(["compensation_failed", "order", "tenant", "t1", "0", 2])
  })

  it("lists without conditions and validates the page", async () => {
    const scripted = createScriptedPgPool(() => [])
    const store = new DrizzlePgWorkflowStore(scripted.pool)
    expect(await store.list({})).toEqual({ instances: [], nextCursor: null })
    expect(squash(scripted.calls[0]!.sql)).toBe("SELECT * FROM public.workflows ORDER BY id LIMIT $1")
    expect(scripted.calls[0]!.params).toEqual([51])
    await expect(store.list({ limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("reopens compensation with a compare-and-set on the status and the revision it read", async () => {
    const scripted = createScriptedPgPool((call) => (call.sql.startsWith("SELECT") ? [workflowRow()] : { rows: [], rowCount: 1 }))
    expect(await new DrizzlePgWorkflowStore(scripted.pool).reopenCompensation("wf1", RUN_AT)).toBe(true)
    expect(squash(scripted.calls[1]!.sql)).toBe("UPDATE public.workflows SET status=$1,outcome=$2,step_attempt=$3,wake_at=$4,revision=$5,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$6 AND status='compensation_failed' AND revision=$7")
    expect(scripted.calls[1]!.params).toEqual(["compensating", null, 0, null, 5, "wf1", 4])
  })

  it("does not apply when the row is unknown, in another state, or changed since it was read", async () => {
    expect(await new DrizzlePgWorkflowStore(createScriptedPgPool(() => []).pool).reopenCompensation("wf1")).toBe(false)
    const live = createScriptedPgPool(() => [workflowRow({ status: "running" })])
    expect(await new DrizzlePgWorkflowStore(live.pool).reopenCompensation("wf1")).toBe(false)
    expect(live.calls).toHaveLength(1)
    const raced = createScriptedPgPool((call) => (call.sql.startsWith("SELECT") ? [workflowRow()] : { rows: [], rowCount: 0 }))
    expect(await new DrizzlePgWorkflowStore(raced.pool).reopenCompensation("wf1")).toBe(false)
    const failing = createScriptedPgPool((call) => { if (call.sql.startsWith("SELECT")) return [workflowRow()]; throw new Error("down") })
    await expect(new DrizzlePgWorkflowStore(failing.pool).reopenCompensation("wf1")).rejects.toThrow("down")
  })
})

describe("PostgreSQL atomic record backend list", () => {
  const dead = { envelope: { messageId: "o1", eventType: "e", payloadVersion: 1, payload: {} }, scopeId: "s", idempotencyKey: "k", state: "dead_lettered", attempt: 3, claim: null, lastFailure: { code: "X", occurredAt: RUN_AT.toISOString() } }

  it("lists stored records by key with state, scope and cursor conditions, never a placeholder row", async () => {
    const scripted = createScriptedPgPool(() => [{ record_key: "s:o1", record: dead }, { record_key: "s:o2", record: dead }])
    const backend = new PgAtomicRecordBackend<unknown, unknown>({ pool: scripted.pool as never, table: "app.records", encodeKey: () => "k" })
    expect(await backend.list({ state: "dead_lettered", scopeId: "s", after: "s:a", limit: 5 })).toEqual([{ key: "s:o1", record: dead }, { key: "s:o2", record: dead }])
    expect(squash(scripted.calls[0]!.sql)).toBe("SELECT record_key, record FROM app.records WHERE record->>'state' IS NOT NULL AND record->>'state' = $1::text AND record->>'scopeId' = $2::text AND record_key > $3::text ORDER BY record_key LIMIT $4")
    expect(scripted.calls[0]!.params).toEqual(["dead_lettered", "s", "s:a", 5])
    await backend.list({ limit: 2 })
    expect(squash(scripted.calls[1]!.sql)).toBe("SELECT record_key, record FROM app.records WHERE record->>'state' IS NOT NULL ORDER BY record_key LIMIT $1")
    expect(scripted.calls[1]!.params).toEqual([2])
    expect(scripted.events).toContain("release")
  })

  it("the outbox store lists through it and requeues in a locked transaction", async () => {
    const scripted = createScriptedPgPool((call) => {
      if (call.sql.includes("SELECT record_key")) return [{ record_key: "s:o1", record: dead }]
      if (call.sql.includes("FOR UPDATE")) return [{ record: dead }]
      if (call.sql.includes("clock_timestamp")) return [{ now: RUN_AT }]
      return { rows: [], rowCount: 1 }
    })
    const store = createDrizzlePgOutboxStore(new PgAtomicRecordBackend({ pool: scripted.pool as never, table: "app.records", encodeKey: (key: { scopeId: string; messageId: string }) => `${key.scopeId}:${key.messageId}` }) as never)
    const page = await store.list({ state: "dead_lettered" })
    expect(page).toEqual({ records: [dead], nextCursor: null })
    expect(await store.requeue({ messageId: "o1", scopeId: "s" as never })).toMatchObject({ state: "pending", attempt: 0, claim: null })
    const update = scripted.calls.find((call) => call.sql.startsWith("UPDATE app.records"))!
    expect(JSON.parse(update.params[1] as string)).toMatchObject({ state: "pending", attempt: 0 })
    expect(scripted.events).toContain("COMMIT")
    const missing = createScriptedPgPool((call) => (call.sql.includes("FOR UPDATE") ? [{ record: null }] : call.sql.includes("clock_timestamp") ? [{ now: RUN_AT }] : { rows: [], rowCount: 1 }))
    const absent = createDrizzlePgOutboxStore(new PgAtomicRecordBackend({ pool: missing.pool as never, table: "app.records", encodeKey: () => "k" }) as never)
    await expect(absent.requeue({ messageId: "x", scopeId: "s" as never })).rejects.toBeInstanceOf(ConflictError)
    expect(missing.events).toContain("ROLLBACK")
  })
})
