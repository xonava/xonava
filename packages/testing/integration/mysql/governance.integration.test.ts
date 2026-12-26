import type { Pool } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { getTableColumns } from "drizzle-orm"
import { afterAll, beforeAll, describe } from "vitest"
import {
  createDrizzleMySqlAuditRetention, createDrizzleMySqlIdempotencyStore, DrizzleMySqlJobStore, createDrizzleMySqlLegalHoldStore, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, createDrizzleMySqlGovernanceScrubber, mysqlGovernanceScrubTables, registerMySqlApprovalEntities, createDrizzleMySqlGovernanceRequestStore, createDrizzleMySqlSubjectKeyStore, createDrizzleMySqlOutboxTableRetention,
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
import { createDrizzleMySqlAuditChain, createMySqlLeaseStore, createMySqlTagGenerationStore, DrizzleMySqlScheduleStore } from "@xonava/adapters/drizzle-mysql"
import { registerTableUseTests, type TableUseStores } from "../shared/tableUses.js"
import { inlineKeyring, inlineRecord, inlineSealer } from "../shared/auditInline.js"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { DAY, registerGovernancePruneTests, registerMissingDomainTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const DATABASE = uniqueMySqlDatabase("governance")
const tables = createMySqlFrameworkSchema()

const LEASE_SCOPE = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })

describe("MySQL legal holds", () => {
  let pool: Pool
  let harness: GovernancePruneHarness
  let stores: TableUseStores
  let records = 0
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
    const inline = createDrizzleMySqlPersistenceProvider({ db: db as never, registry: registry as never, auditTable: tables.audit, auditSealer: inlineSealer, auditInline: { keyring: inlineKeyring, markers: tables.auditChainMarkers, heads: tables.auditChainHeads } } as never)
    stores = {
      requests: createDrizzleMySqlGovernanceRequestStore(db as never, tables.governanceRequests), keys: createDrizzleMySqlSubjectKeyStore(db as never, tables.governanceSubjectKeys),
      notifications: createDrizzleMySqlNotificationStore(db as never, tables), temporal: new DrizzleMySqlTemporalHistoryStore(pool),
      own: {
        audit_chain_heads: () => (inline as unknown as SemanticAtomicBatchProvider).executeSemanticAtomicBatch([auditCommand(inlineRecord(`use-${++records}`, "t1"))]),
        audit_chain_markers: () => createDrizzleMySqlAuditChain({ db, table: tables.audit, markers: tables.auditChainMarkers, heads: tables.auditChainHeads, keyring: inlineKeyring }).verify(),
        cache_generations: () => createMySqlTagGenerationStore(pool).getTagGeneration("t"),
        leases: () => createMySqlLeaseStore(pool).acquire({ scopeId: LEASE_SCOPE, namespace: "jobs", resourceId: `r${++records}` }, "w1", 1_000),
        schedules: () => new DrizzleMySqlScheduleStore(pool).claimDueSchedules({ workerId: "w1", limit: 1, leaseDurationMs: 1_000 }),
      },
    }
    harness = {
      scrubber: createDrizzleMySqlGovernanceScrubber(db, mysqlGovernanceScrubTables(tables)),
      sealedScrubber: (fieldEncryption) => createDrizzleMySqlGovernanceScrubber(db, mysqlGovernanceScrubTables(tables), { fieldEncryption }),
      dialect: "mysql", db, tables: tables as unknown as Tables, holds: createDrizzleMySqlLegalHoldStore(db as never, tables.governanceHolds),
      exec: (statement) => pool.query(statement.replaceAll("{schema}", "")),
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
  registerTableUseTests(() => harness, () => stores)
  registerMissingDomainTests(() => harness)
})
