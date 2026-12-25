import type { Pool } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { getTableColumns } from "drizzle-orm"
import { afterAll, beforeAll, describe } from "vitest"
import {
  createDrizzleMySqlAuditRetention, createDrizzleMySqlIdempotencyStore, DrizzleMySqlJobStore, createDrizzleMySqlLegalHoldStore, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, createDrizzleMySqlGovernanceScrubber, registerMySqlApprovalEntities, createDrizzleMySqlGovernanceRequestStore, createDrizzleMySqlSubjectKeyStore, createDrizzleMySqlOutboxTableRetention,
  DrizzleMySqlJobProgressStore, DrizzleMySqlQuotaStore, DrizzleMySqlSequenceStore, DrizzleMySqlTemporalHistoryStore, DrizzleMySqlWorkflowStore, MySqlAtomicRecordBackend,
} from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { registerGovernanceStoreContract } from "../../src/contracts/governanceStores.js"
import { createDrizzleMySqlNotificationStore, createDrizzleMySqlWebhookStore, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-mysql"
import { createMachineIdentity, createMachineIdentityStore } from "@xonava/core/machine-identity"
import { WEBHOOK_DELIVERY_ENTITY, WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { approvalRetentionPrune } from "@xonava/core/approval"
import { DAY, registerGovernancePruneTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const DATABASE = uniqueMySqlDatabase("governance")
const tables = createMySqlFrameworkSchema()

describe("MySQL legal holds", () => {
  let pool: Pool
  let harness: GovernancePruneHarness
  beforeAll(async () => {
    const admin = mysqlPoolFor(new URL(mysqlCertificationUrl()).pathname.slice(1))
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    await applyShippedMySqlMigrations(pool)
    const db = drizzle(pool)
    const jobs = new DrizzleMySqlJobStore(pool, { executionHistory: "required" })
    const progress = new DrizzleMySqlJobProgressStore(pool)
    const workflows = new DrizzleMySqlWorkflowStore(pool)
    const idempotency = createDrizzleMySqlIdempotencyStore(db as never, tables.idempotency) as unknown as { prune(request: object): Promise<{ deleted: number }> }
    const audit = createDrizzleMySqlAuditRetention(db as never, tables.audit)
    const outbox = createDrizzleMySqlOutboxTableRetention(db as never, tables.outbox, { delivery: { get: async () => ({ state: "published" }) as never } })
    const inbox = new MySqlAtomicRecordBackend<string, never>(pool, "atomic_records", (key) => key)
    const registry = new DrizzleMySqlEntityRegistry()
    registerMySqlApprovalEntities(registry as never, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions })
    registerMachineIdentityEntities(registry as never, tables as never)
    for (const [entity, table] of [[WEBHOOK_DELIVERY_ENTITY, tables.webhookDeliveries], [WEBHOOK_ENDPOINT_ENTITY, tables.webhookEndpoints]] as const) (registry as { register(...args: unknown[]): unknown }).register(entity, table, getTableColumns(table))
    const persistence = createDrizzleMySqlPersistenceProvider({ db: db as never, registry: registry as never })
    const holdStore = createDrizzleMySqlLegalHoldStore(db as never, tables.governanceHolds)
    harness = {
      scrubber: createDrizzleMySqlGovernanceScrubber(db, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions, webhookDeliveries: tables.webhookDeliveries, serviceAccounts: tables.serviceAccounts, apiKeys: tables.apiKeys }),
      sealedScrubber: (fieldEncryption) => createDrizzleMySqlGovernanceScrubber(db, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions, webhookDeliveries: tables.webhookDeliveries, serviceAccounts: tables.serviceAccounts, apiKeys: tables.apiKeys }, { fieldEncryption }),
      dialect: "mysql", db, tables: tables as unknown as Tables, holds: createDrizzleMySqlLegalHoldStore(db as never, tables.governanceHolds),
      reset: async () => { for (const name of ["approval_decisions", "approval_proposals", "jobs", "job_executions", "job_progress", "idempotency", "audit", "outbox", "workflow_signals", "workflows", "temporal_revisions", "temporal_snapshots", "sequences", "quota_windows", "quota_receipts", "atomic_records", "governance_holds", "framework_notifications", "webhook_deliveries", "webhook_endpoints", "service_accounts", "api_keys", "machine_identity_claims"]) await pool.query(`DELETE FROM \`${name}\``) },
      webhooks: createDrizzleMySqlWebhookStore(db as never, tables), persistence: persistence as never,
      prunes: {
        apiKeys: async () => (await createMachineIdentity({ store: createMachineIdentityStore(persistence as never), environment: { services: { clock: { now: () => new Date() } } } as never, authorize: () => true, scopes: { operations: [], entities: {} } }).pruneKeys({ olderThanMs: DAY })).deleted,
        notifications: async () => createDrizzleMySqlNotificationStore(db as never, tables).prune(new Date(Date.now() - DAY).toISOString(), 10),
        webhookDeliveries: async () => createDrizzleMySqlWebhookStore(db as never, tables).pruneDeliveries(new Date(Date.now() - DAY).toISOString(), 10),
        approvals: async () => (await approvalRetentionPrune(persistence, { olderThanMs: DAY, holds: holdStore }).run(10)).deleted,
        jobs: async () => (await jobs.prune({ completedTtlMs: DAY })).deleted,
        jobProgress: async () => (await progress.prune()).deleted,
        idempotency: async () => (await idempotency.prune({ retention: { completedTtlMs: DAY, abandonedTtlMs: DAY } })).deleted,
        audit: async () => (await audit.prune({ olderThanMs: DAY })).deleted,
        outboxTable: async () => (await outbox.prune({ olderThanMs: DAY })).deleted,
        workflowSignals: async () => (await workflows.prune({ olderThanMs: DAY })).deleted,
        workflowInstances: async () => (await workflows.pruneInstances({ olderThanMs: DAY })).deleted,
        temporal: async () => (await new DrizzleMySqlTemporalHistoryStore(pool).prune({ olderThanMs: DAY })).deleted,
        sequence: async () => (await new DrizzleMySqlSequenceStore(pool).prune({ name: "invoice", beforePeriod: "2100" })).deleted,
        quota: async () => (await new DrizzleMySqlQuotaStore(pool as never).prune({ olderThanMs: 0 })).deleted,
        quotaReceipts: async () => (await new DrizzleMySqlQuotaStore(pool as never).prune({ olderThanMs: 0 })).deleted,
        inbox: async () => inbox.prune({ state: "processed", timeField: "processedAt", ttlMs: DAY, limit: 100 }),
      },
    }
  }, 120_000)
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })
  registerGovernancePruneTests(() => harness)
  describe("store contract", () => {
    beforeAll(async () => { await harness.reset() })
    registerGovernanceStoreContract(() => ({ holds: harness.holds, requests: createDrizzleMySqlGovernanceRequestStore(harness.db, tables.governanceRequests), keys: createDrizzleMySqlSubjectKeyStore(harness.db, tables.governanceSubjectKeys) }))
  })
})
