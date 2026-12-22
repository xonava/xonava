import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, json, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { DrizzleMySqlEntityRegistry, DrizzleMySqlJobProgressStore, DrizzleMySqlJobStore, DrizzleMySqlSequenceStore, DrizzleMySqlTemporalHistoryStore, DrizzleMySqlWorkflowStore, bindMySqlAdminPorts, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { defineWorkflowPinningScenarios, pinningRegistry } from "../shared/workflowPinning.js"
import { defineDryRunCountScenarios } from "../shared/dryRunCounts.js"
import { defineRetentionAdminScenarios } from "../shared/retentionAdmin.js"
import { defineAdminAtomicityScenarios, defineAdminConcurrencyScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios, type AdminEnvironmentDriver } from "../shared/adminStores.js"

const DATABASE = uniqueMySqlDatabase("admin_stores")
const auditTable = mysqlTable("admin_audit", {
  id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull(), tenantId: varchar("tenant_id", { length: 100 }),
  action: varchar("action", { length: 100 }).notNull(), resourceType: varchar("resource_type", { length: 100 }).notNull(), resourceId: varchar("resource_id", { length: 100 }).notNull(),
  actorId: varchar("actor_id", { length: 100 }).notNull(), actorType: varchar("actor_type", { length: 50 }).notNull(), oldValue: json("old_value"), newValue: json("new_value"), metadata: json("metadata"),
})

describe("MySQL operator actions on the real stores", () => {
  let pool: Pool
  let admin: Pool
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => { const value = (get() as never)[property as never] as unknown; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(get()) : value } })
  let jobsStore: DrizzleMySqlJobStore | undefined
  let workflows: DrizzleMySqlWorkflowStore | undefined
  let outbox: ReturnType<typeof createMySqlOutboxStore> | undefined
  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), database: DATABASE, connectionLimit: 10 })
    await bootstrapMySqlFixture(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
    await pool.query("CREATE TABLE admin_audit (id VARCHAR(100) PRIMARY KEY, created_at DATETIME(3) NOT NULL, tenant_id VARCHAR(100) NULL, action VARCHAR(100) NOT NULL, resource_type VARCHAR(100) NOT NULL, resource_id VARCHAR(100) NOT NULL, actor_id VARCHAR(100) NOT NULL, actor_type VARCHAR(50) NOT NULL, old_value JSON NULL, new_value JSON NULL, metadata JSON NULL) ENGINE=InnoDB")
  })
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin?.end() })

  const env: AdminEnvironmentDriver = {
    get persistence() { return (envPersistence ??= createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry: new DrizzleMySqlEntityRegistry() })) },
    auditSinkFactory: createDrizzleMySqlAuditSinkFactory(auditTable) as never,
    auditRows: async (action) => Number(((await pool.query("SELECT COUNT(*) AS n FROM admin_audit WHERE action = ?", [action]))[0] as { n: number }[])[0]!.n),
  }
  let envPersistence: ReturnType<typeof createDrizzleMySqlPersistenceProvider> | undefined
  const jobPorts = bindMySqlAdminPorts(({ pool: joined }) => { const store = new DrizzleMySqlJobStore(joined as never, { executionHistory: "required" }); return { store, admin: store, retention: store, progressRetention: new DrizzleMySqlJobProgressStore(joined as never) } as never })
  const workflowPorts = bindMySqlAdminPorts(({ pool: joined }) => { const store = new DrizzleMySqlWorkflowStore(joined as never); return { store, admin: store, signalRetention: store, instanceRetention: store, registry: pinningRegistry() } })
  const outboxPorts = bindMySqlAdminPorts(({ pool: joined }) => { const store = createMySqlOutboxStore(joined as never); return { store, admin: store, retention: store } })
  const jobsDriver = { label: "mysql", store: lazy(() => (jobsStore ??= new DrizzleMySqlJobStore(pool, { executionHistory: "required" }))) as never, ports: jobPorts, env, ageFinishedJobs: async (days: number) => { await pool.query("UPDATE jobs SET completed_at = UTC_TIMESTAMP(3) - INTERVAL ? DAY WHERE completed_at IS NOT NULL", [days]) }, reset: async () => { await pool.query("DELETE FROM job_progress"); await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs"); await pool.query("DELETE FROM admin_audit") } }
  const workflowsDriver = { label: "mysql", store: lazy(() => (workflows ??= new DrizzleMySqlWorkflowStore(pool))), ports: workflowPorts, env, reset: async () => { await pool.query("DELETE FROM workflow_signals"); await pool.query("DELETE FROM workflows"); await pool.query("DELETE FROM admin_audit") } }
  const outboxDriver = { label: "mysql", store: lazy(() => (outbox ??= createMySqlOutboxStore(pool))), ports: outboxPorts, env, reset: async () => { await pool.query("DELETE FROM atomic_records"); await pool.query("DELETE FROM admin_audit") } }
  defineJobAdminScenarios(jobsDriver)
  defineWorkflowAdminScenarios(workflowsDriver)
  defineWorkflowPinningScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
  const temporalPorts = bindMySqlAdminPorts(({ pool: joined }) => ({ retention: new DrizzleMySqlTemporalHistoryStore(joined as never) }))
  const sequencePorts = bindMySqlAdminPorts(({ pool: joined }) => ({ retention: new DrizzleMySqlSequenceStore(joined as never), definitions: [{ name: "invoice", reset: "month", timeZone: "UTC", periodFormat: "iso" }] as never }))
  defineRetentionAdminScenarios({
    label: "mysql", env,
    workflows: { store: lazy(() => (workflows ??= new DrizzleMySqlWorkflowStore(pool))), ports: workflowPorts, reset: workflowsDriver.reset, age: async (ids, days) => { await pool.query("UPDATE workflows SET updated_at = UTC_TIMESTAMP(3) - INTERVAL ? DAY WHERE id IN (?)", [days, ids]) }, ids: async () => ((await pool.query("SELECT id FROM workflows"))[0] as { id: string }[]).map((row) => row.id) },
    temporal: temporalPorts,
    sequence: { ports: sequencePorts, seed: async (periods) => { await pool.query("DELETE FROM sequences"); for (const period of periods) await pool.query("INSERT INTO sequences(scope_id, name, period, value) VALUES ('s', 'invoice', ?, 1)", [period]) }, periods: async () => ((await pool.query("SELECT period FROM sequences WHERE name = 'invoice' ORDER BY period"))[0] as { period: string }[]).map((row) => row.period) },
  })
  defineDryRunCountScenarios({
    label: "mysql", env, jobs: jobsDriver, outbox: outboxDriver, workflows: workflowsDriver,
    temporal: { ports: temporalPorts, store: { append: (value: never) => new DrizzleMySqlTemporalHistoryStore(pool as never).append(value), saveSnapshot: (value: never) => new DrizzleMySqlTemporalHistoryStore(pool as never).saveSnapshot(value) } as never, reset: async () => { for (const table of ["temporal_snapshots", "temporal_revisions", "temporal_heads"]) await pool.query(`DELETE FROM ${table}`) } },
    sequence: { ports: sequencePorts, seed: async (periods) => { await pool.query("DELETE FROM sequences"); for (const period of periods) await pool.query("INSERT INTO sequences(scope_id, name, period, value) VALUES ('s', 'invoice', ?, 1)", [period]) } },
    rows: async (table) => Number(((await pool.query(`SELECT COUNT(*) AS n FROM ${table === "outbox_delivery_records" ? "atomic_records" : table}`))[0] as Array<{ n: number }>)[0]!.n),
    seedOrphanProgress: async () => { for (const id of ["ghost-1", "ghost-2", "ghost-3"]) await pool.query("INSERT INTO job_progress(job_id, attempt, sequence, updated_at) VALUES (?, 1, 1, UTC_TIMESTAMP(3))", [id]) },
    ageWorkflows: async (days) => { await pool.query("UPDATE workflow_signals SET closed_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY) WHERE closed_at IS NOT NULL", [days]); await pool.query("UPDATE workflows SET updated_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY) WHERE id <> 'live'", [days]) },
  })
  defineAdminAtomicityScenarios({ label: "mysql", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
  defineAdminConcurrencyScenarios({ label: "mysql", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
  describe("the pool shim", () => {
    const root = () => env.persistence as InteractiveTransactionProvider
    const probe = bindMySqlAdminPorts(({ pool: joined }) => ({ pool: joined }))
    const rows = async () => Number(((await pool.query("SELECT COUNT(*) AS n FROM shim_probe"))[0] as { n: number }[])[0]!.n)
    beforeAll(async () => { await pool.query("CREATE TABLE shim_probe (id INT PRIMARY KEY)") })
    it("keeps the operation's transaction alive across a store's own begin and commit, and rolls both back together", async () => {
      await expect(root().runInTransaction(async (scoped) => {
        const connection = await probe.bind(scoped).pool.getConnection()
        await connection.beginTransaction(); await connection.query("INSERT INTO shim_probe VALUES (1)"); await connection.commit()
        await probe.bind(scoped).pool.query("INSERT INTO shim_probe VALUES (2)")
        throw new Error("operation failed after the store committed")
      })).rejects.toThrow()
      expect(await rows()).toBe(0)
      await root().runInTransaction(async (scoped) => {
        const connection = await probe.bind(scoped).pool.getConnection()
        await connection.beginTransaction(); await connection.query("INSERT INTO shim_probe VALUES (1)"); await connection.rollback()
        await connection.beginTransaction(); await connection.query("INSERT INTO shim_probe VALUES (2)"); await connection.commit()
      })
      expect(await rows()).toBe(1)
    })
    it("runs the job store's lease-expiry dead-lettering through the shim, committing and rolling back with the operation", async () => {
      const system = { scope: "system" as const }
      const seed = new DrizzleMySqlJobStore(pool, { executionHistory: "required" })
      const stale = async () => {
        const job = await seed.enqueue({ requester: system, job: { jobType: "shim.probe", jobVersion: 1, payload: {}, executionScope: { kind: "system", systemKey: "shim" }, maxAttempts: 1 } } as never)
        await pool.query("UPDATE jobs SET status='running', attempt=1, worker_id='w-gone', claim_token='t', lease_expires_at=TIMESTAMPADD(SECOND,-60,UTC_TIMESTAMP(3)) WHERE id=?", [job.id])
        return job.id
      }
      const state = async (id: string) => ({
        status: ((await pool.query("SELECT status FROM jobs WHERE id=?", [id]))[0] as { status: string }[])[0]!.status,
        history: Number(((await pool.query("SELECT COUNT(*) AS n FROM job_executions WHERE job_id=? AND status='dead_letter'", [id]))[0] as { n: number }[])[0]!.n),
      })
      const sweep = (scoped: unknown) => bindMySqlAdminPorts(({ pool: joined }) => new DrizzleMySqlJobStore(joined as never, { executionHistory: "required" })).bind(scoped as never).claimDue({ workerId: "w-sweep", limit: 5, leaseDurationMs: 1_000, requester: system })
      const rolledBack = await stale()
      await expect(root().runInTransaction(async (scoped) => { await sweep(scoped); throw new Error("operation failed after the sweep") })).rejects.toThrow("operation failed")
      expect(await state(rolledBack)).toEqual({ status: "running", history: 0 })
      await root().runInTransaction(async (scoped) => { await sweep(scoped) })
      expect(await state(rolledBack)).toEqual({ status: "dead_letter", history: 1 })
    })
    it("refuses to begin a transaction on the read binding", async () => {
      const connection = await probe.bind(root()).pool.getConnection()
      await expect(connection.beginTransaction()).rejects.toThrow("outside the operation's transaction")
      await expect(connection.query("START TRANSACTION ISOLATION LEVEL SERIALIZABLE")).rejects.toThrow()
    })
  })
})
