import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, json, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { DrizzleMySqlEntityRegistry, DrizzleMySqlJobProgressStore, DrizzleMySqlJobStore, DrizzleMySqlWorkflowStore, bindMySqlAdminPorts, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl } from "./database.js"
import { defineAdminAtomicityScenarios, defineAdminConcurrencyScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios, type AdminEnvironmentDriver } from "../shared/adminStores.js"

const DATABASE = "framework_df_admin_stores"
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
  const workflowPorts = bindMySqlAdminPorts(({ pool: joined }) => { const store = new DrizzleMySqlWorkflowStore(joined as never); return { store, admin: store, signalRetention: store } })
  const outboxPorts = bindMySqlAdminPorts(({ pool: joined }) => { const store = createMySqlOutboxStore(joined as never); return { store, admin: store, retention: store } })
  const jobsDriver = { label: "mysql", store: lazy(() => (jobsStore ??= new DrizzleMySqlJobStore(pool, { executionHistory: "required" }))) as never, ports: jobPorts, env, ageFinishedJobs: async (days: number) => { await pool.query("UPDATE jobs SET completed_at = UTC_TIMESTAMP(3) - INTERVAL ? DAY WHERE completed_at IS NOT NULL", [days]) }, reset: async () => { await pool.query("DELETE FROM job_progress"); await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs"); await pool.query("DELETE FROM admin_audit") } }
  const workflowsDriver = { label: "mysql", store: lazy(() => (workflows ??= new DrizzleMySqlWorkflowStore(pool))), ports: workflowPorts, env, reset: async () => { await pool.query("DELETE FROM workflow_signals"); await pool.query("DELETE FROM workflows"); await pool.query("DELETE FROM admin_audit") } }
  const outboxDriver = { label: "mysql", store: lazy(() => (outbox ??= createMySqlOutboxStore(pool))), ports: outboxPorts, env, reset: async () => { await pool.query("DELETE FROM atomic_records"); await pool.query("DELETE FROM admin_audit") } }
  defineJobAdminScenarios(jobsDriver)
  defineWorkflowAdminScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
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
    it("refuses to begin a transaction on the read binding", async () => {
      const connection = await probe.bind(root()).pool.getConnection()
      await expect(connection.beginTransaction()).rejects.toThrow("outside the operation's transaction")
      await expect(connection.query("START TRANSACTION ISOLATION LEVEL SERIALIZABLE")).rejects.toThrow()
    })
  })
})
