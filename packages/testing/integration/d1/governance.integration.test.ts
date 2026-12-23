import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { afterAll, beforeAll, describe } from "vitest"
import {
  createDrizzleD1AuditRetention, createDrizzleD1IdempotencyStore, createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleD1LegalHoldStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, createDrizzleD1GovernanceScrubber, registerD1ApprovalEntities, createDrizzleD1GovernanceRequestStore, createDrizzleD1SubjectKeyStore, createDrizzleD1OutboxTableRetention,
  D1AtomicRecordBackend, DrizzleD1JobProgressStore, DrizzleD1SequenceStore, DrizzleD1TemporalHistoryStore, DrizzleD1WorkflowStore,
} from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { temporaryD1Fixture } from "./database.js"
import { registerGovernanceStoreContract } from "../../src/contracts/governanceStores.js"
import { approvalRetentionPrune } from "@xonava/core/approval"
import { DAY, registerGovernancePruneTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const tables = createD1FrameworkSchema()

describe("D1 legal holds", () => {
  let fixture: Awaited<ReturnType<typeof temporaryD1Fixture>>
  let harness: GovernancePruneHarness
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
    const persistence = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never })
    const holdStore = createDrizzleD1LegalHoldStore(db as never, tables.governanceHolds)
    harness = {
      scrubber: createDrizzleD1GovernanceScrubber(db, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions }),
      dialect: "d1", db, tables: tables as unknown as Tables, holds: createDrizzleD1LegalHoldStore(db as never, tables.governanceHolds),
      reset: async () => { for (const table of [tables.approvalDecisions, tables.approvals, tables.jobs, tables.jobExecutions, tables.jobProgress, tables.idempotencyReceipts, tables.auditRecords, tables.outboxEvents, tables.workflowSignals, tables.workflows, tables.temporalRevisions, tables.temporalSnapshots, tables.sequences, tables.inboxRecords, tables.governanceHolds]) await db.delete(table) },
      prunes: {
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
        inbox: async () => inbox.prune({ state: "processed", timeField: "processedAt", ttlMs: DAY, limit: 100 }),
      },
    }
  }, 120_000)
  afterAll(async () => { await fixture.close(); await fixture.cleanup() })
  registerGovernancePruneTests(() => harness)
  describe("store contract", () => {
    beforeAll(async () => { await harness.reset() })
    registerGovernanceStoreContract(() => ({ holds: harness.holds, requests: createDrizzleD1GovernanceRequestStore(harness.db, tables.governanceRequests), keys: createDrizzleD1SubjectKeyStore(harness.db, tables.governanceSubjectKeys) }))
  })
})
