import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { DrizzlePgJobProgressStore, DrizzlePgWorkflowStore, PgAtomicRecordBackend, bindPgAdminPorts, createDrizzleAuditSinkFactory, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgOutboxStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineAdminAtomicityScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios, type AdminEnvironmentDriver } from "../shared/adminStores.js"

const SCHEMA = "df_admin_stores"
const { jobs, jobExecutions: execs } = createPgFrameworkSchema({ schema: SCHEMA })
const auditTable = pgSchema(SCHEMA).table("admin_audit", {
  id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), tenantId: text("tenant_id"), action: text("action").notNull(),
  resourceType: text("resource_type").notNull(), resourceId: text("resource_id").notNull(), actorId: text("actor_id").notNull(), actorType: text("actor_type").notNull(),
  impersonatedByAdminId: text("impersonated_by_admin_id"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})

describe("PostgreSQL operator actions on the real stores", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) as DrizzleJobStore
  const workflowStore = new DrizzlePgWorkflowStore(pool, { schema: SCHEMA })
  const outboxStore = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  const jobConfig = { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } } as const
  const env: AdminEnvironmentDriver = {
    persistence: createDrizzlePersistenceProvider({ db: drizzle(pool) as never, registry: { get: () => undefined } as never }),
    auditSinkFactory: createDrizzleAuditSinkFactory(auditTable) as never,
    auditRows: async (action) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.admin_audit WHERE action = $1`, [action])).rows[0].n),
  }
  const jobPorts = bindPgAdminPorts(({ session, pool: joined }) => { const store = createDrizzleJobStore(session, jobConfig) as never as DrizzleJobStore; return { store, admin: store, retention: store, progressRetention: new DrizzlePgJobProgressStore(joined as never, { schema: SCHEMA }) } as never })
  const workflowPorts = bindPgAdminPorts(({ pool: joined }) => { const store = new DrizzlePgWorkflowStore(joined as never, { schema: SCHEMA }); return { store, admin: store, signalRetention: store } })
  const outboxPorts = bindPgAdminPorts(({ pool: joined }) => { const store = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool: joined as never, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` })); return { store, admin: store, retention: store } })
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA)
    await pool.query(`CREATE TABLE ${SCHEMA}.admin_audit (id text PRIMARY KEY, created_at timestamptz NOT NULL, tenant_id text, action text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, actor_id text NOT NULL, actor_type text NOT NULL, impersonated_by_admin_id text, old_value text, new_value text, metadata text)`)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  const jobsDriver = { label: "postgres", store: jobStore as never, ports: jobPorts, env, ageFinishedJobs: async (days: number) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET completed_at = now() - ($1 * interval '1 day') WHERE completed_at IS NOT NULL`, [days]) }, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.job_progress, ${SCHEMA}.admin_audit`) } }
  const workflowsDriver = { label: "postgres", store: workflowStore, ports: workflowPorts, env, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.workflow_signals, ${SCHEMA}.workflows, ${SCHEMA}.admin_audit`) } }
  const outboxDriver = { label: "postgres", store: outboxStore, ports: outboxPorts, env, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox_delivery_records, ${SCHEMA}.admin_audit`) } }
  defineJobAdminScenarios(jobsDriver)
  defineWorkflowAdminScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
  defineAdminAtomicityScenarios({ label: "postgres", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
})
