import pg from "pg"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { DrizzlePgJobProgressStore, DrizzlePgSequenceStore, DrizzlePgTemporalHistoryStore, DrizzlePgWorkflowStore, PgAtomicRecordBackend, bindPgAdminPorts, createDrizzleAuditSinkFactory, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgOutboxStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineDryRunCountScenarios } from "../shared/dryRunCounts.js"
import { defineRetentionAdminScenarios } from "../shared/retentionAdmin.js"
import { defineWorkflowPinningScenarios, pinningRegistry } from "../shared/workflowPinning.js"
import { defineAdminAtomicityScenarios, defineAdminConcurrencyScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios, type AdminEnvironmentDriver } from "../shared/adminStores.js"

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
  const workflowPorts = bindPgAdminPorts(({ pool: joined }) => { const store = new DrizzlePgWorkflowStore(joined as never, { schema: SCHEMA }); return { store, admin: store, signalRetention: store, instanceRetention: store, registry: pinningRegistry() } })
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
  defineWorkflowPinningScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
  const temporalPorts = bindPgAdminPorts(({ pool: joined }) => ({ retention: new DrizzlePgTemporalHistoryStore(joined as never, SCHEMA) }))
  const sequencePorts = bindPgAdminPorts(({ pool: joined }) => ({ retention: new DrizzlePgSequenceStore(joined as never, SCHEMA), definitions: [{ name: "invoice", reset: "month", timeZone: "UTC", periodFormat: "iso" }] as never }))
  defineRetentionAdminScenarios({
    label: "postgres", env,
    workflows: { store: workflowStore, ports: workflowPorts, reset: workflowsDriver.reset, age: async (ids, days) => { await pool.query(`UPDATE ${SCHEMA}.workflows SET updated_at = now() - ($2 * interval '1 day') WHERE id = ANY($1)`, [ids, days]) }, ids: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.workflows`)).rows.map((row) => String(row.id)) },
    temporal: temporalPorts,
    sequence: { ports: sequencePorts, seed: async (periods) => { await pool.query(`DELETE FROM ${SCHEMA}.sequences`); for (const period of periods) await pool.query(`INSERT INTO ${SCHEMA}.sequences(scope_id, name, period, value) VALUES ('s', 'invoice', $1, 1)`, [period]) }, periods: async () => (await pool.query(`SELECT period FROM ${SCHEMA}.sequences WHERE name = 'invoice' ORDER BY period`)).rows.map((row) => String(row.period)) },
  })
  defineDryRunCountScenarios({
    label: "postgres", env, jobs: jobsDriver, outbox: outboxDriver, workflows: workflowsDriver,
    temporal: { ports: temporalPorts, store: new DrizzlePgTemporalHistoryStore(pool as never, SCHEMA) as never, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.temporal_snapshots, ${SCHEMA}.temporal_revisions, ${SCHEMA}.temporal_heads`) } },
    sequence: { ports: sequencePorts, seed: async (periods) => { await pool.query(`DELETE FROM ${SCHEMA}.sequences`); for (const period of periods) await pool.query(`INSERT INTO ${SCHEMA}.sequences(scope_id, name, period, value) VALUES ('s', 'invoice', $1, 1)`, [period]) } },
    rows: async (table) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.${table}`)).rows[0].n),
    seedOrphanProgress: async () => { for (const id of ["ghost-1", "ghost-2", "ghost-3"]) await pool.query(`INSERT INTO ${SCHEMA}.job_progress(job_id, attempt, sequence, updated_at) VALUES ($1, 1, 1, now())`, [id]) },
    ageWorkflows: async (days) => { await pool.query(`UPDATE ${SCHEMA}.workflow_signals SET closed_at = now() - ($1 * interval '1 day') WHERE closed_at IS NOT NULL`, [days]); await pool.query(`UPDATE ${SCHEMA}.workflows SET updated_at = now() - ($1 * interval '1 day') WHERE id <> 'live'`, [days]) },
  })
  defineAdminAtomicityScenarios({ label: "postgres", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
  defineAdminConcurrencyScenarios({ label: "postgres", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
  describe("the pool shim", () => {
    const root = () => env.persistence as InteractiveTransactionProvider
    const probe = bindPgAdminPorts(({ pool: joined }) => ({ pool: joined }))
    const rows = async () => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.shim_probe`)).rows[0].n)
    beforeAll(async () => { await pool.query(`CREATE TABLE ${SCHEMA}.shim_probe (id int PRIMARY KEY)`) })
    it("keeps the operation's transaction alive across a store's own BEGIN and COMMIT, and rolls both back together", async () => {
      await expect(root().runInTransaction(async (scoped) => {
        const client = await probe.bind(scoped).pool.connect()
        await client.query("BEGIN"); await client.query(`INSERT INTO ${SCHEMA}.shim_probe VALUES (1)`); await client.query("COMMIT")
        await probe.bind(scoped).pool.query(`INSERT INTO ${SCHEMA}.shim_probe VALUES (2)`)
        throw new Error("operation failed after the store committed")
      })).rejects.toThrow()
      expect(await rows()).toBe(0)
      await root().runInTransaction(async (scoped) => {
        const client = await probe.bind(scoped).pool.connect()
        await client.query("BEGIN"); await client.query(`INSERT INTO ${SCHEMA}.shim_probe VALUES (1)`); await client.query("ROLLBACK")
        await client.query("BEGIN"); await client.query(`INSERT INTO ${SCHEMA}.shim_probe VALUES (2)`); await client.query("COMMIT")
      })
      expect(await rows()).toBe(1)
    })
    it("refuses to begin a transaction on the read binding", async () => {
      const client = await probe.bind(root()).pool.connect()
      await expect(client.query("BEGIN")).rejects.toThrow("outside the operation's transaction")
      await expect((await probe.bind(root()).pool.connect()).query("BEGIN ISOLATION LEVEL SERIALIZABLE")).rejects.toThrow()
    })
  })
})
