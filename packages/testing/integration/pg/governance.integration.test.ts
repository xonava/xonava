import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import {
  createDrizzleJobStore, createDrizzlePgAuditRetention, createDrizzlePgIdempotencyStore, createDrizzlePgLegalHoldStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, createDrizzlePgGovernanceScrubber, registerPgApprovalEntities, createDrizzlePgGovernanceRequestStore, createDrizzlePgSubjectKeyStore, createDrizzlePgOutboxTableRetention,
  createPgSession, DrizzlePgJobProgressStore, DrizzlePgSequenceStore, DrizzlePgTemporalHistoryStore, DrizzlePgWorkflowStore, PgAtomicRecordBackend, type DrizzleJobStore,
} from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { registerGovernanceStoreContract } from "../../src/contracts/governanceStores.js"
import { approvalRetentionPrune } from "@xonava/core/approval"
import { DAY, registerGovernancePruneTests, type GovernancePruneHarness, type Tables } from "../shared/governancePrunes.js"

const SCHEMA = "df_governance"
const tables = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL legal holds", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const db = drizzle(pool)
  const session = createPgSession(db as never)
  let harness: GovernancePruneHarness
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
    const persistence = createDrizzlePersistenceProvider({ db: db as never, registry: registry as never })
    const holdStore = createDrizzlePgLegalHoldStore(db as never, tables.governanceHolds)
    harness = {
      scrubber: createDrizzlePgGovernanceScrubber(db, { approvals: tables.approvals, approvalDecisions: tables.approvalDecisions }),
      dialect: "pg", db, tables: tables as unknown as Tables, holds: createDrizzlePgLegalHoldStore(db, tables.governanceHolds),
      reset: async () => { await pool.query(`TRUNCATE ${["approval_decisions", "approval_proposals", "jobs", "job_executions", "job_progress", "idempotency_receipts", "audit_records", "outbox_events", "workflows", "workflow_signals", "temporal_revisions", "temporal_snapshots", "sequences", "inbox_records", "governance_holds"].map((name) => `${SCHEMA}.${name}`).join(", ")}`) },
      prunes: {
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
})
