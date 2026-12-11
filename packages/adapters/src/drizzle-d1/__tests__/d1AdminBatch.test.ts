import { getTableColumns } from "drizzle-orm"
import { describe, expect, it, vi } from "vitest"
import { createWorkflowRegistry, defineWorkflow, planWorkflowMigration } from "@xonava/core/workflow"
import { testAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import { ConfigurationError } from "@xonava/core/domain"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { D1_ADMIN_NAMESPACE, D1_ADMIN_WRITABLE_FIELDS, DrizzleEntityRegistry, createD1JobAdminBatch, createD1OutboxAdminBatch, createD1WorkflowAdminBatch } from "@xonava/adapters/drizzle-d1"

const schema = createD1FrameworkSchema()
const NOW = new Date("2026-06-01T00:00:00.000Z")
const requester = { scope: "platform", platformKey: "p", actorId: "u" } as never

/** A select chain that records nothing and resolves each call to the next queued result set. */
function fakeDb(...results: unknown[][]) {
  const queue = [...results]
  const chain = (): Record<string, unknown> => {
    const self: Record<string, unknown> = {}
    for (const method of ["from", "where", "orderBy", "limit"]) self[method] = () => self
    self.offset = () => Promise.resolve(queue.shift() ?? [])
    return self
  }
  return { select: vi.fn(() => chain()) } as never
}

const jobPlans = (db: unknown = fakeDb(), maxBatchItems?: number) => createD1JobAdminBatch({
  registry: new DrizzleEntityRegistry(), db: db as never, jobsTable: schema.jobs, executionsTable: schema.jobExecutions,
  columnMap: { jobs: getTableColumns(schema.jobs) as never, executions: getTableColumns(schema.jobExecutions) as never }, ...(maxBatchItems === undefined ? {} : { maxBatchItems }),
})
const job = (patch: Record<string, unknown> = {}) => ({ id: "j1", status: "failed", currentAttempt: 2, leaseOwner: null, claimToken: null, ...patch }) as never

describe("D1 operator batch planners: jobs", () => {
  it("registers its entities in the admin namespace and exposes the writable columns it writes", () => {
    const registry = new DrizzleEntityRegistry()
    createD1JobAdminBatch({ registry, db: fakeDb() as never, jobsTable: schema.jobs, executionsTable: schema.jobExecutions, columnMap: { jobs: getTableColumns(schema.jobs) as never, executions: getTableColumns(schema.jobExecutions) as never } })
    expect(registry.get("jobs", D1_ADMIN_NAMESPACE)).toBeDefined()
    expect(registry.get("jobExecutions", D1_ADMIN_NAMESPACE)).toBeDefined()
    for (const field of ["status", "attempts", "claimToken", "leaseOwner", "record", "wakeAtMs", "workerId"]) expect(D1_ADMIN_WRITABLE_FIELDS.has(field)).toBe(true)
    expect(Object.isFrozen(D1_ADMIN_WRITABLE_FIELDS)).toBe(true)
  })

  it("requeues a failed or dead-lettered job with a compare-and-set on its status and scope, and reports the others as not applied", async () => {
    const plans = jobPlans()
    for (const status of ["failed", "dead_letter"]) {
      const plan = await plans.requeue({ job: job({ status }), requester, now: NOW } as never)
      expect(plan.result).toEqual({ applied: true })
      expect(plan.commands).toHaveLength(1)
      expect(plan.commands[0]).toMatchObject({ kind: "update", id: "j1", values: { status: "pending", attempts: 0, startedAt: null, completedAt: null, resultPayload: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null } })
      expect(JSON.stringify((plan.commands[0] as { condition: unknown }).condition)).toContain(status)
    }
    for (const status of ["pending", "running", "succeeded", "cancelled"]) expect(await plans.requeue({ job: job({ status }), requester, now: NOW } as never)).toEqual({ commands: [], result: { applied: false, reason: "INVALID_STATE" } })
  })

  it("pins a tenant requester's tenant id into the requeue condition", async () => {
    const plan = await jobPlans().requeue({ job: job(), requester: { scope: "tenant", tenantId: "t9", actorId: "u" }, now: NOW } as never)
    expect(JSON.stringify((plan.commands[0] as { condition: unknown }).condition)).toContain("t9")
  })

  it("cancels with a history row, pinning status, attempt, lease and claim of the job it read", async () => {
    const plans = jobPlans()
    const plan = await plans.cancel({ job: job({ status: "running", leaseOwner: "w1", claimToken: "c1" }), requester, now: NOW, reason: "stop" } as never)
    expect(plan.result).toEqual({ applied: true })
    expect(plan.commands.map((command) => command.kind)).toEqual(["update", "insert"])
    const condition = JSON.stringify((plan.commands[0] as { condition: unknown }).condition)
    for (const pin of ["running", "w1", "c1"]) expect(condition).toContain(pin)
    expect(plan.commands[0]).toMatchObject({ values: { status: "cancelled", lastError: "stop", leaseOwner: null, claimToken: null, leaseExpiresAt: null } })
    expect(plan.commands[1]).toMatchObject({ values: { jobId: "j1", attempt: 2, workerId: "cancellation", status: "cancelled", errorMessage: "stop" } })
    const unleased = await plans.cancel({ job: job({ status: "pending" }), requester, now: NOW } as never)
    expect(JSON.stringify((unleased.commands[0] as { condition: unknown }).condition)).toContain("isNull")
    expect(unleased.commands[1]).toMatchObject({ values: { errorMessage: null } })
    expect(unleased.commands[0]).toMatchObject({ values: { lastError: null } })
  })

  it("reports a job that is already terminal as not applied without planning anything", async () => {
    for (const status of ["succeeded", "cancelled", "dead_letter"]) {
      expect(await jobPlans().cancel({ job: job({ status }), requester, now: NOW } as never)).toEqual({ commands: [], result: { applied: false, reason: "INVALID_STATE" } })
    }
  })

  it("plans a prune as deletes by id with the window as condition, history included, and reports it drained when fewer than wanted were found", async () => {
    const db = fakeDb([{ id: "a" }, { id: "b" }], [{ id: "e1", jobId: "a" }, { id: "e2", jobId: "a" }, { id: "e3", jobId: "b" }])
    const plan = await jobPlans(db).prune({ completedTtlMs: 86_400_000, limit: 10, now: NOW } as never)
    expect(plan.result).toEqual({ deleted: 2, drained: true })
    expect(plan.commands.map((command) => [command.kind, (command as { id: string }).id])).toEqual([["delete", "a"], ["delete", "e1"], ["delete", "e2"], ["delete", "b"], ["delete", "e3"]])
    expect(JSON.stringify((plan.commands[0] as { condition: unknown }).condition)).toContain("completedAt")
    expect(JSON.stringify((plan.commands[1] as { condition: unknown }).condition)).toContain("a")
  })

  it("reports nothing to prune as drained with no commands", async () => {
    expect(await jobPlans(fakeDb([])).prune({ completedTtlMs: 86_400_000, limit: 10, now: NOW } as never)).toEqual({ commands: [], result: { deleted: 0, drained: true } })
  })

  it("keeps a prune inside the batch budget: the limit is clamped, a job whose history does not fit waits, the first job always goes", async () => {
    // maxBatchItems 7: the audit record costs 1, each delete 2, so 3 rows.
    const full = await jobPlans(fakeDb([{ id: "a" }, { id: "b" }, { id: "c" }], []), 7).prune({ completedTtlMs: 86_400_000, limit: 50, now: NOW } as never)
    expect(full.commands).toHaveLength(3)
    expect(full.result).toEqual({ deleted: 3, drained: false })
    const split = await jobPlans(fakeDb([{ id: "a" }, { id: "b" }], [{ id: "e1", jobId: "a" }, { id: "e2", jobId: "a" }, { id: "e3", jobId: "b" }, { id: "e4", jobId: "b" }]), 7).prune({ completedTtlMs: 86_400_000, limit: 50, now: NOW } as never)
    expect(split.commands.map((command) => (command as { id: string }).id)).toEqual(["a", "e1", "e2"])
    expect(split.result).toEqual({ deleted: 1, drained: false })
    const first = await jobPlans(fakeDb([{ id: "a" }], [{ id: "e1", jobId: "a" }, { id: "e2", jobId: "a" }, { id: "e3", jobId: "a" }, { id: "e4", jobId: "a" }]), 3).prune({ completedTtlMs: 86_400_000, limit: 50, now: NOW } as never)
    expect(first.commands.map((command) => (command as { id: string }).id)).toEqual(["a"])
    expect(first.result).toEqual({ deleted: 1, drained: false })
  })

  it("refuses a batch too small to hold one delete and its guard plus the audit record", async () => {
    for (const size of [0, 1, 2]) await expect(jobPlans(fakeDb(), size).prune({ completedTtlMs: 1, limit: 1, now: NOW } as never)).rejects.toBeInstanceOf(ConfigurationError)
    await expect(jobPlans(fakeDb([]), 3).prune({ completedTtlMs: 1, limit: 1, now: NOW } as never)).resolves.toMatchObject({ result: { deleted: 0 } })
  })
})

describe("D1 operator batch planners: workflows", () => {
  const plans = () => createD1WorkflowAdminBatch({ registry: new DrizzleEntityRegistry(), workflowsTable: schema.workflows })
  const failed = (patch: Record<string, unknown> = {}) => ({ id: "w1", status: "compensation_failed", revision: 7, compensationStack: ["undo"], stepAttempt: 3, outcome: { kind: "failed" }, wakeAt: null, ...patch }) as never

  it("reports a workflow that is not compensation_failed as not applied", async () => {
    expect(await plans().reopenCompensation({ instance: { id: "w1", status: "running", revision: 1, compensationStack: [] } as never, now: NOW } as never)).toEqual({ commands: [], result: false })
  })

  it("rethrows what is not a state error", async () => {
    await expect(plans().reopenCompensation({ instance: null as never, now: NOW } as never)).rejects.toBeInstanceOf(Error)
  })

  it("plans the reopen as a compare-and-set on the revision it read and on its status", async () => {
    const plan = await plans().reopenCompensation({ instance: failed(), now: NOW } as never)
    expect(plan.result).toBe(true)
    expect(plan.commands).toHaveLength(1)
    expect(plan.commands[0]).toMatchObject({ kind: "update", id: "w1", expectedVersion: 7, values: { status: "compensating", leaseOwner: null, claimToken: null, leaseExpiresAtMs: null, updatedAtMs: NOW.getTime() } })
    expect(JSON.stringify((plan.commands[0] as { condition: unknown }).condition)).toContain("compensation_failed")
  })
})

describe("D1 operator batch planners: workflow migration", () => {
  const plans = () => createD1WorkflowAdminBatch({ registry: new DrizzleEntityRegistry(), workflowsTable: schema.workflows })
  const registry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => ({ ...(value as object), v2: true }) }])
  for (const version of [1, 2]) registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
  const scope = { kind: "tenant", tenantId: "t1" } as const
  const instance = (patch: Record<string, unknown> = {}) => ({ id: "w1", workflowType: "order", workflowVersion: 1, executionScope: scope, status: "waiting", currentStep: "pay", variables: { n: 1 }, revision: 7, compensationStack: [], leaseOwner: null, leaseExpiresAt: null, authority: testAuthority(scope), ...patch }) as never
  const planFor = (patch: Record<string, unknown> = {}) => planWorkflowMigration({ instance: instance(patch), registry, toVersion: 2 })

  it("plans one compare-and-set on the revision, version, type and status the plan was read at", async () => {
    const plan = await plans().migrateVersion!({ instance: instance(), plan: planFor(), now: NOW } as never)
    expect(plan.result).toBe(true)
    expect(plan.commands).toHaveLength(1)
    expect(plan.commands[0]).toMatchObject({ kind: "update", id: "w1", expectedVersion: 7, values: { workflowVersion: 2, variables: JSON.stringify({ n: 1, v2: true }), leaseOwner: null, claimToken: null, leaseExpiresAtMs: null, updatedAtMs: NOW.getTime() } })
    const condition = JSON.stringify((plan.commands[0] as { condition: unknown }).condition)
    expect(condition).toContain("workflowVersion"); expect(condition).toContain("workflowType"); expect(condition).toContain("pending")
  })

  it("is not applied when the instance moved since the plan, holds a live lease, or is not in a migratable status", async () => {
    const p = planFor()
    const live = { leaseOwner: "w", leaseExpiresAt: new Date(NOW.getTime() + 1_000) }
    for (const patch of [{ revision: 8 }, { workflowVersion: 2 }, { workflowType: "refund" }, { id: "w2" }, live, { status: "compensating" }, { status: "succeeded" }]) {
      expect(await plans().migrateVersion!({ instance: instance(patch), plan: p, now: NOW } as never), JSON.stringify(patch)).toEqual({ commands: [], result: false })
    }
    // A lapsed lease does not hold the instance.
    expect((await plans().migrateVersion!({ instance: instance({ leaseOwner: "w", leaseExpiresAt: new Date(NOW.getTime() - 1) }), plan: p, now: NOW } as never)).result).toBe(true)
  })

  it("refuses a forged plan", async () => {
    await expect(plans().migrateVersion!({ instance: instance(), plan: { ...planFor() }, now: NOW } as never)).rejects.toThrow(/issued by planWorkflowMigration/)
  })

  it("writes only fields an operator authorization must list as writable", () => {
    for (const field of ["workflowVersion", "variables"]) expect(D1_ADMIN_WRITABLE_FIELDS.has(field)).toBe(true)
  })
})

describe("D1 operator batch planners: outbox", () => {
  const record = (patch: Record<string, unknown> = {}) => JSON.stringify({ state: "dead_lettered", attempts: 3, ...patch })
  const database = (rows: { first?: unknown; all?: unknown[] }) => {
    const statement = { bind: vi.fn(() => statement), first: vi.fn(async () => rows.first ?? null), all: vi.fn(async () => ({ results: rows.all ?? [] })) }
    return { prepare: vi.fn(() => statement), statement } as never as { prepare: ReturnType<typeof vi.fn>; statement: { bind: ReturnType<typeof vi.fn> } }
  }
  const plans = (db: unknown, extra: Record<string, unknown> = {}) => createD1OutboxAdminBatch({ registry: new DrizzleEntityRegistry(), database: db as never, recordsTable: schema.outboxDeliveryRecords, tableName: "framework_outbox_delivery_records", ...extra })
  const key = { scopeId: "s", messageId: "m1" } as never

  it("rejects an unsafe table name before any statement exists", () => {
    expect(() => plans(database({}), { tableName: "x; DROP TABLE y" })).toThrow(ConfigurationError)
  })

  it("reports a missing delivery record as not applied", async () => {
    expect(await plans(database({})).requeue({ key, now: NOW } as never)).toEqual({ commands: [], result: false })
  })

  it("reads the record with its revision and updates it pinned to that revision, encoding the key as the backend does", async () => {
    const db = database({ first: { record: record({ state: "dead_lettered" }), revision: 4 } })
    const plan = await plans(db).requeue({ key, now: NOW } as never)
    expect(db.statement.bind).toHaveBeenCalledWith("s:m1")
    expect(plan.result).toBe(true)
    expect(plan.commands[0]).toMatchObject({ kind: "update", id: "s:m1", expectedVersion: 4 })
    const custom = await plans(database({ first: { record: record(), revision: 1 } }), { encodeKey: (k: { messageId: string }) => `custom/${k.messageId}` }).requeue({ key, now: NOW } as never)
    expect(custom.commands[0]).toMatchObject({ id: "custom/m1" })
  })

  it("reports a record that is not dead-lettered as not applied", async () => {
    expect(await plans(database({ first: { record: record({ state: "pending" }), revision: 1 } })).requeue({ key, now: NOW } as never)).toEqual({ commands: [], result: false })
  })

  it("rethrows what is not a conflict", async () => {
    await expect(plans(database({ first: { record: "not json", revision: 1 } })).requeue({ key, now: NOW } as never)).rejects.toBeInstanceOf(SyntaxError)
  })

  it("lists published records older than the window and deletes each at the revision it was read at", async () => {
    const db = database({ all: [{ record_key: "k1", revision: 2 }, { record_key: "k2", revision: 5 }] })
    const plan = await plans(db).prune({ publishedTtlMs: 86_400_000, limit: 10, now: NOW } as never)
    expect(plan.result).toEqual({ deleted: 2, drained: true })
    expect(plan.commands).toMatchObject([{ kind: "delete", id: "k1", expectedVersion: 2 }, { kind: "delete", id: "k2", expectedVersion: 5 }])
    expect(db.statement.bind.mock.calls[0]).toEqual(["published", expect.anything(), 10])
  })

  it("clamps the prune to the batch budget and reports a full page as not drained", async () => {
    const db = database({ all: [{ record_key: "k1", revision: 1 }, { record_key: "k2", revision: 1 }, { record_key: "k3", revision: 1 }] })
    const plan = await plans(db, { maxBatchItems: 7 }).prune({ publishedTtlMs: 86_400_000, limit: 100, now: NOW } as never)
    expect(db.statement.bind.mock.calls[0]![2]).toBe(3)
    expect(plan.result).toEqual({ deleted: 3, drained: false })
  })

  it("refuses to prune on a statement that cannot list rows", async () => {
    const db = { prepare: () => ({ bind: () => ({}) }) }
    await expect(plans(db).prune({ publishedTtlMs: 86_400_000, limit: 1, now: NOW } as never)).rejects.toBeInstanceOf(ConfigurationError)
  })
})
