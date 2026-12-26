import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import {
  createDrizzleJobStore, createDrizzlePgAuditRetention, createDrizzlePgIdempotencyStore, createDrizzlePgLegalHoldStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, createDrizzlePgGovernanceScrubber, pgGovernanceScrubTables, registerPgApprovalEntities, createDrizzlePgGovernanceRequestStore, createDrizzlePgSubjectKeyStore, createDrizzlePgOutboxTableRetention,
  createPgSession, DrizzlePgJobProgressStore, DrizzlePgQuotaStore, DrizzlePgSequenceStore, DrizzlePgTemporalHistoryStore, DrizzlePgWorkflowStore, PgAtomicRecordBackend, type DrizzleJobStore,
} from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { registerGovernanceStoreContract } from "../../src/contracts/governanceStores.js"
import { createDrizzlePgNotificationStore, createDrizzlePgWebhookStore, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-pg"
import { createMachineIdentity, createMachineIdentityStore } from "@xonava/core/machine-identity"
import { WEBHOOK_DELIVERY_ENTITY, WEBHOOK_ENDPOINT_ENTITY } from "@xonava/core/webhooks"
import { approvalRetentionPrune } from "@xonava/core/approval"
import { createDrizzlePgAuditChain, createDrizzleScheduleStore, createPgLeaseStore } from "@xonava/adapters/drizzle-pg"
import { createDbTagGenerationStore } from "@xonava/adapters/cache"
import { registerTableUseTests, type TableUseStores } from "../shared/tableUses.js"
import { inlineKeyring, inlineRecord, inlineSealer } from "../shared/auditInline.js"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { DAY, registerGovernancePruneTests, registerMissingDomainTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const SCHEMA = "df_governance"
const tables = createPgFrameworkSchema({ schema: SCHEMA })

const LEASE_SCOPE = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })

describe("PostgreSQL legal holds", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const db = drizzle(pool)
  const session = createPgSession(db as never)
  let harness: GovernancePruneHarness
  let stores: TableUseStores
  let records = 0
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await applyShippedPgMigrations(pool, SCHEMA)
    const columns = getTableColumns(tables.jobs)
    const jobs = createDrizzleJobStore(session, { jobsTable: tables.jobs, executionsTable: tables.jobExecutions, executionHistory: "required", columnMap: { jobs: columns as never, executions: getTableColumns(tables.jobExecutions) as never } }) as DrizzleJobStore
    const progress = new DrizzlePgJobProgressStore(pool, { schema: SCHEMA, jobColumns: columns as never })
    const workflows = new DrizzlePgWorkflowStore(pool, { schema: SCHEMA })
    const idempotency = createDrizzlePgIdempotencyStore(session, tables.idempotencyReceipts)
    const audit = createDrizzlePgAuditRetention(session, tables.auditRecords)
    const outbox = createDrizzlePgOutboxTableRetention(db as never, tables.outboxEvents, { delivery: { get: async () => ({ state: "published" }) as never } })
    const inbox = new PgAtomicRecordBackend<string, never>({ pool, table: `${SCHEMA}.inbox_records`, encodeKey: (key) => key })
    const registry = new DrizzleEntityRegistry()
    registerPgApprovalEntities(registry as never, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions })
    registerMachineIdentityEntities(registry as never, tables as never)
    for (const [entity, table] of [[WEBHOOK_DELIVERY_ENTITY, tables.webhookDeliveries], [WEBHOOK_ENDPOINT_ENTITY, tables.webhookEndpoints]] as const) (registry as { register(...args: unknown[]): unknown }).register(entity, table, getTableColumns(table))
    const persistence = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never })
    const holdStore = createDrizzlePgLegalHoldStore(db as never, tables.governanceHolds)
    const inline = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never, auditTable: tables.auditRecords, auditSealer: inlineSealer, auditInline: { keyring: inlineKeyring, markers: tables.auditChainMarkers, heads: tables.auditChainHeads } } as never)
    const deliveries = new PgAtomicRecordBackend<string, never>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => key })
    const schedules = createDrizzleScheduleStore(session, { schedulesTable: tables.schedules, columnMap: { schedules: getTableColumns(tables.schedules) as never } })
    stores = {
      requests: createDrizzlePgGovernanceRequestStore(db as never, tables.governanceRequests), keys: createDrizzlePgSubjectKeyStore(db as never, tables.governanceSubjectKeys),
      notifications: createDrizzlePgNotificationStore(db as never, tables), temporal: new DrizzlePgTemporalHistoryStore(pool, SCHEMA),
      own: {
        audit_chain_heads: () => (inline as unknown as SemanticAtomicBatchProvider).executeSemanticAtomicBatch([auditCommand(inlineRecord(`use-${++records}`, "t1"))]),
        audit_chain_markers: () => createDrizzlePgAuditChain({ db, table: tables.auditRecords, markers: tables.auditChainMarkers, heads: tables.auditChainHeads, keyring: inlineKeyring }).verify(),
        outbox_delivery_records: () => deliveries.prune({ state: "published", timeField: "publishedAt", ttlMs: DAY, limit: 1 }),
        tag_generations: () => createDbTagGenerationStore({ db: db as never, table: tables.tagGenerations }).getTagGeneration("t"),
        lease_records: () => createPgLeaseStore(pool, `${SCHEMA}.lease_records`).acquire({ scopeId: LEASE_SCOPE, namespace: "jobs", resourceId: `r${++records}` }, "w1", 1_000),
        schedules: () => schedules.claimDueSchedules({ workerId: "w1", limit: 1, leaseDurationMs: 1_000 }),
      },
    }
    harness = {
      scrubber: createDrizzlePgGovernanceScrubber(db, pgGovernanceScrubTables(tables)),
      sealedScrubber: (fieldEncryption) => createDrizzlePgGovernanceScrubber(db, pgGovernanceScrubTables(tables), { fieldEncryption }),
      dialect: "pg", db, tables: tables as unknown as Tables, holds: createDrizzlePgLegalHoldStore(db, tables.governanceHolds),
      exec: (statement) => pool.query(statement.replaceAll("{schema}", `${SCHEMA}.`)),
      reset: async () => { await pool.query(`TRUNCATE ${["approval_decisions", "approval_proposals", "jobs", "job_executions", "job_progress", "idempotency_receipts", "audit_records", "outbox_events", "workflows", "workflow_signals", "temporal_revisions", "temporal_snapshots", "sequences", "quota_windows", "quota_receipts", "inbox_records", "governance_holds", "framework_notifications", "webhook_deliveries", "webhook_endpoints", "service_accounts", "api_keys", "machine_identity_claims"].map((name) => `${SCHEMA}.${name}`).join(", ")}`) },
      webhooks: createDrizzlePgWebhookStore(db as never, tables), persistence: persistence as never,
      prunes: {
        apiKeys: async () => (await createMachineIdentity({ store: createMachineIdentityStore(persistence as never), environment: { services: { clock: { now: () => new Date() } } } as never, authorize: () => true, scopes: { operations: [], entities: {} } }).pruneKeys({ olderThanMs: DAY })).deleted,
        notifications: async () => createDrizzlePgNotificationStore(db as never, tables).prune(new Date(Date.now() - DAY).toISOString(), 10),
        webhookDeliveries: async () => createDrizzlePgWebhookStore(db as never, tables).pruneDeliveries(new Date(Date.now() - DAY).toISOString(), 10),
        approvals: async () => (await approvalRetentionPrune(persistence, { olderThanMs: DAY, holds: holdStore }).run(10)).deleted,
        jobs: async () => (await jobs.prune({ completedTtlMs: DAY })).deleted,
        jobProgress: async () => (await progress.prune()).deleted,
        idempotency: async () => (await idempotency.prune({ retention: { completedTtlMs: DAY, abandonedTtlMs: DAY } })).deleted,
        audit: async () => (await audit.prune({ olderThanMs: DAY })).deleted,
        outboxTable: async () => (await outbox.prune({ olderThanMs: DAY })).deleted,
        workflowSignals: async () => (await workflows.prune({ olderThanMs: DAY })).deleted,
        workflowInstances: async () => (await workflows.pruneInstances({ olderThanMs: DAY })).deleted,
        temporal: async () => (await new DrizzlePgTemporalHistoryStore(pool, SCHEMA).prune({ olderThanMs: DAY })).deleted,
        sequence: async () => (await new DrizzlePgSequenceStore(pool, SCHEMA).prune({ name: "invoice", beforePeriod: "2100" })).deleted,
        quota: async () => (await new DrizzlePgQuotaStore(pool, SCHEMA).prune({ olderThanMs: 0 })).deleted,
        quotaReceipts: async () => (await new DrizzlePgQuotaStore(pool, SCHEMA).prune({ olderThanMs: 0 })).deleted,
        inbox: async () => inbox.prune({ state: "processed", timeField: "processedAt", ttlMs: DAY, limit: 100 }),
      },
    }
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  registerGovernancePruneTests(() => harness)
  describe("store contract", () => {
    beforeAll(async () => { await harness.reset() })
    registerGovernanceStoreContract(() => ({ holds: harness.holds, requests: createDrizzlePgGovernanceRequestStore(harness.db, tables.governanceRequests), keys: createDrizzlePgSubjectKeyStore(harness.db, tables.governanceSubjectKeys) }))
  })
  registerTableUseTests(() => harness, () => stores)
  registerMissingDomainTests(() => harness)
})
