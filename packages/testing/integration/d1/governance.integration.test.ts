import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createDrizzleD1AuditRetention, createDrizzleD1IdempotencyStore, createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleD1LegalHoldStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, createDrizzleD1GovernanceScrubber, d1GovernanceScrubTables, registerD1ApprovalEntities, createDrizzleD1GovernanceRequestStore, createDrizzleD1SubjectKeyStore, createDrizzleD1OutboxTableRetention,
  D1AtomicRecordBackend, createD1JobAdminBatch, createD1OutboxAdminBatch, DrizzleD1JobProgressStore, DrizzleD1QuotaStore, DrizzleD1SequenceStore, DrizzleD1TemporalHistoryStore, DrizzleD1WorkflowStore,
} from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { temporaryD1Fixture } from "./database.js"
import { registerGovernanceStoreContract } from "../../src/contracts/governanceStores.js"
import { createDrizzleD1NotificationStore, createDrizzleD1WebhookStore, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-d1"
import { createMachineIdentity, createMachineIdentityStore } from "@xonava/core/machine-identity"
import { WEBHOOK_DELIVERY_ENTITY, WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { approvalRetentionPrune } from "@xonava/core/approval"
import { newLegalHold, releaseFields } from "@xonava/core/governance"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { createD1LeaseStore, createDrizzleD1AssertionRetention, createDrizzleD1AuditChain, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { createDbTagGenerationStore } from "@xonava/adapters/cache"
import { registerTableUseTests, type TableUseStores } from "../shared/tableUses.js"
import { inlineKeyring } from "../shared/auditInline.js"
import { DAY, registerGovernancePruneTests, registerMissingDomainTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const tables = createD1FrameworkSchema()

const LEASE_SCOPE = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })

describe("D1 legal holds", () => {
  let fixture: Awaited<ReturnType<typeof temporaryD1Fixture>>
  let harness: GovernancePruneHarness
  let stores: TableUseStores
  let records = 0
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const d1 = fixture.db as never
    const db = drizzle(d1)
    const jobs = createDrizzleJobStore(createDrizzleD1Adapter(db as never).repository, { jobsTable: tables.jobs, executionsTable: tables.jobExecutions, executionHistory: "required", columnMap: { jobs: getTableColumns(tables.jobs) as never, executions: getTableColumns(tables.jobExecutions) as never } } as never) as unknown as { prune(request: object): Promise<{ deleted: number }> }
    const progress = new DrizzleD1JobProgressStore(d1)
    const workflows = new DrizzleD1WorkflowStore(d1)
    const idempotency = createDrizzleD1IdempotencyStore(db as never, tables.idempotencyReceipts) as unknown as { prune(request: object): Promise<{ deleted: number }> }
    const audit = createDrizzleD1AuditRetention(db as never, tables.auditRecords)
    const outbox = createDrizzleD1OutboxTableRetention(db as never, tables.outboxEvents, { delivery: { get: async () => ({ state: "published" }) as never } })
    const inbox = new D1AtomicRecordBackend<string, never>({ database: d1, table: "framework_inbox_records", encodeKey: (key) => key })
    const registry = new DrizzleEntityRegistry()
    registerD1ApprovalEntities(registry as never, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions })
    registerMachineIdentityEntities(registry as never, tables as never)
    for (const [entity, table] of [[WEBHOOK_DELIVERY_ENTITY, tables.webhookDeliveries], [WEBHOOK_ENDPOINT_ENTITY, tables.webhookEndpoints]] as const) (registry as { register(...args: unknown[]): unknown }).register(entity, table, getTableColumns(table))
    const persistence = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never, mutationAssertionTable: tables.idempotencyAssertions })
    const holdStore = createDrizzleD1LegalHoldStore(db as never, tables.governanceHolds)
    const deliveries = new D1AtomicRecordBackend<string, never>({ database: d1, table: "framework_outbox_delivery_records", encodeKey: (key) => key })
    const schedules = createDrizzleScheduleStore(createDrizzleD1Adapter(db as never).repository, { schedulesTable: tables.schedules, columnMap: { schedules: getTableColumns(tables.schedules) as never } })
    stores = {
      requests: createDrizzleD1GovernanceRequestStore(db as never, tables.governanceRequests), keys: createDrizzleD1SubjectKeyStore(db as never, tables.governanceSubjectKeys),
      notifications: createDrizzleD1NotificationStore(db as never, tables), temporal: new DrizzleD1TemporalHistoryStore(d1),
      own: {
        idempotency_assertions: () => createDrizzleD1AssertionRetention(db as never, tables.idempotencyAssertions).prune({ olderThanMs: DAY }),
        audit_chain_markers: () => createDrizzleD1AuditChain({ db, table: tables.auditRecords, markers: tables.auditChainMarkers, keyring: inlineKeyring }).verify(),
        framework_outbox_delivery_records: () => deliveries.prune({ state: "published", timeField: "publishedAt", ttlMs: DAY, limit: 1 }),
        tag_generations: () => createDbTagGenerationStore({ db: db as never, table: tables.tagGenerations }).getTagGeneration("t"),
        framework_lease_records: () => createD1LeaseStore(d1, "framework_lease_records").acquire({ scopeId: LEASE_SCOPE, namespace: "jobs", resourceId: `r${++records}` }, "w1", 1_000),
        schedules: () => schedules.claimDueSchedules({ workerId: "w1", limit: 1, leaseDurationMs: 1_000 }),
      },
    }
    harness = {
      scrubber: createDrizzleD1GovernanceScrubber(db, d1GovernanceScrubTables(tables)),
      sealedScrubber: (fieldEncryption) => createDrizzleD1GovernanceScrubber(db, d1GovernanceScrubTables(tables), { fieldEncryption }),
      dialect: "d1", db, tables: tables as unknown as Tables, holds: createDrizzleD1LegalHoldStore(db as never, tables.governanceHolds),
      exec: (statement) => fixture.db.prepare(statement.replaceAll("{schema}", "")).run(),
      reset: async () => { for (const table of [tables.approvalDecisions, tables.approvals, tables.jobs, tables.jobExecutions, tables.jobProgress, tables.idempotencyReceipts, tables.auditRecords, tables.outboxEvents, tables.workflowSignals, tables.workflows, tables.temporalRevisions, tables.temporalSnapshots, tables.sequences, tables.quotaWindows, tables.quotaReceipts, tables.inboxRecords, tables.governanceHolds, tables.notifications, tables.webhookDeliveries, tables.webhookEndpoints, tables.serviceAccounts, tables.apiKeys, tables.machineIdentityClaims]) await db.delete(table) },
      webhooks: createDrizzleD1WebhookStore(db as never, tables), persistence: persistence as never,
      prunes: {
        apiKeys: async () => (await createMachineIdentity({ store: createMachineIdentityStore(persistence as never), environment: { services: { clock: { now: () => new Date() } } } as never, authorize: () => true, scopes: { operations: [], entities: {} } }).pruneKeys({ olderThanMs: DAY })).deleted,
        notifications: async () => createDrizzleD1NotificationStore(db as never, tables).prune(new Date(Date.now() - DAY).toISOString(), 10),
        webhookDeliveries: async () => createDrizzleD1WebhookStore(db as never, tables).pruneDeliveries(new Date(Date.now() - DAY).toISOString(), 10),
        approvals: async () => (await approvalRetentionPrune(persistence, { olderThanMs: DAY, holds: holdStore }).run(10)).deleted,
        jobs: async () => (await jobs.prune({ completedTtlMs: DAY })).deleted,
        jobProgress: async () => (await progress.prune()).deleted,
        idempotency: async () => (await idempotency.prune({ retention: { completedTtlMs: DAY, abandonedTtlMs: DAY } })).deleted,
        audit: async () => (await audit.prune({ olderThanMs: DAY })).deleted,
        outboxTable: async () => (await outbox.prune({ olderThanMs: DAY })).deleted,
        workflowSignals: async () => (await workflows.prune({ olderThanMs: DAY })).deleted,
        workflowInstances: async () => (await workflows.pruneInstances({ olderThanMs: DAY })).deleted,
        temporal: async () => (await new DrizzleD1TemporalHistoryStore(d1).prune({ olderThanMs: DAY })).deleted,
        sequence: async () => (await new DrizzleD1SequenceStore(d1).prune({ name: "invoice", beforePeriod: "2100" })).deleted,
        quota: async () => (await new DrizzleD1QuotaStore(d1 as never).prune({ olderThanMs: 0 })).deleted,
        quotaReceipts: async () => (await new DrizzleD1QuotaStore(d1 as never).prune({ olderThanMs: 0 })).deleted,
        inbox: async () => inbox.prune({ state: "processed", timeField: "processedAt", ttlMs: DAY, limit: 100 }),
      },
    }
  }, 120_000)
  afterAll(async () => { await fixture.close(); await fixture.cleanup() })
  registerGovernancePruneTests(() => harness)

  it("a hold stops the operator batch prunes of jobs and delivery records, also one placed after they were planned", async () => {
    await harness.reset()
    const db = drizzle(fixture.db as never)
    await db.delete(tables.outboxDeliveryRecords)
    const old = new Date(Date.now() - 30 * DAY)
    await db.insert(tables.jobs).values({ id: "j1", jobType: "work", jobVersion: 1, tenantId: "t1", scope: "tenant", scopeKey: "t1", payload: "{}", status: "succeeded", runAt: old, idempotencyScope: encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), fingerprint: "f1", completedAt: old, createdAt: old } as never)
    await db.insert(tables.jobExecutions).values({ id: "x1", jobId: "j1", attempt: 1, workerId: "w", status: "succeeded", startedAt: old, finishedAt: old } as never)
    await db.insert(tables.outboxDeliveryRecords).values({ recordKey: "r1", record: JSON.stringify({ state: "published", publishedAt: old.toISOString() }), revision: 1 } as never)
    const registry = new DrizzleEntityRegistry()
    const jobs = createD1JobAdminBatch({ registry, db: db as never, jobsTable: tables.jobs, executionsTable: tables.jobExecutions, columnMap: { jobs: getTableColumns(tables.jobs) as never, executions: getTableColumns(tables.jobExecutions) as never } })
    const outbox = createD1OutboxAdminBatch({ registry, database: fixture.db as never, recordsTable: tables.outboxDeliveryRecords, tableName: "framework_outbox_delivery_records" })
    const provider = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never, mutationAssertionTable: tables.idempotencyAssertions })
    const window = { completedTtlMs: DAY, publishedTtlMs: DAY, limit: 10, cap: 10, now: new Date() }
    const left = async () => [(await db.select().from(tables.jobs)).length, (await db.select().from(tables.jobExecutions)).length, (await db.select().from(tables.outboxDeliveryRecords)).length]
    const planned = [await jobs.prune(window), await outbox.prune(window)]

    const hold = newLegalHold({ tenantId: "t1", target: { kind: "tenant" }, reason: "case 1", actorId: "u1" }, 0, { id: "hold-admin", at: new Date() })
    await harness.holds.place(hold)
    for (const plan of planned) await expect((provider as never as { executeSemanticAtomicBatch(commands: unknown): Promise<unknown> }).executeSemanticAtomicBatch(plan.commands)).rejects.toThrow()
    expect(await left()).toEqual([1, 1, 1])
    expect((await jobs.prune(window)).commands).toEqual([])
    expect((await outbox.prune(window)).commands).toEqual([])
    expect([await jobs.countPrunable!(window), await outbox.countPrunable!(window)].map((counted) => (counted as { count: number }).count)).toEqual([0, 0])

    await harness.holds.release({ tenantId: "t1", id: hold.id, ...releaseFields({ id: hold.id, reason: "closed", actorId: "u1" }, new Date()) })
    for (const plan of [await jobs.prune(window), await outbox.prune(window)]) await (provider as never as { executeSemanticAtomicBatch(commands: unknown): Promise<unknown> }).executeSemanticAtomicBatch(plan.commands)
    expect(await left()).toEqual([0, 0, 0])
  }, 60_000)
  describe("store contract", () => {
    beforeAll(async () => { await harness.reset() })
    registerGovernanceStoreContract(() => ({ holds: harness.holds, requests: createDrizzleD1GovernanceRequestStore(harness.db, tables.governanceRequests), keys: createDrizzleD1SubjectKeyStore(harness.db, tables.governanceSubjectKeys) }))
  })
  registerTableUseTests(() => harness, () => stores)
  registerMissingDomainTests(() => harness)
})
