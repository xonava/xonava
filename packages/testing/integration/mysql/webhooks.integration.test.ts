import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, json, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { DrizzleMySqlEntityRegistry, DrizzleMySqlJobStore, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlIdempotencyStore, createDrizzleMySqlPersistenceProvider, createDrizzleMySqlWebhookStore } from "@xonava/adapters/drizzle-mysql"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { crudIdempotencyDdl, crudIdempotencyTable } from "./crudIdempotencyTable.js"
import { defineWebhookScenarios } from "../shared/webhooks.js"

const DATABASE = uniqueMySqlDatabase("webhooks")
const auditTable = mysqlTable("admin_audit", {
  id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull(), tenantId: varchar("tenant_id", { length: 100 }),
  action: varchar("action", { length: 100 }).notNull(), resourceType: varchar("resource_type", { length: 100 }).notNull(), resourceId: varchar("resource_id", { length: 100 }).notNull(),
  actorId: varchar("actor_id", { length: 100 }).notNull(), actorType: varchar("actor_type", { length: 50 }).notNull(), oldValue: json("old_value"), newValue: json("new_value"), metadata: json("metadata"),
})

describe("MySQL webhooks", () => {
  let pool: Pool
  let admin: Pool
  let jobStore: DrizzleMySqlJobStore | undefined
  let persistence: ReturnType<typeof createDrizzleMySqlPersistenceProvider> | undefined
  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), database: DATABASE, connectionLimit: 10 })
    await bootstrapMySqlFixture(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
    await pool.query("CREATE TABLE admin_audit (id VARCHAR(100) PRIMARY KEY, created_at DATETIME(3) NOT NULL, tenant_id VARCHAR(100) NULL, action VARCHAR(100) NOT NULL, resource_type VARCHAR(100) NOT NULL, resource_id VARCHAR(100) NOT NULL, actor_id VARCHAR(100) NOT NULL, actor_type VARCHAR(50) NOT NULL, old_value JSON NULL, new_value JSON NULL, metadata JSON NULL) ENGINE=InnoDB")
    await pool.query(crudIdempotencyDdl("wh_idempotency"))
  })
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin?.end() })
  defineWebhookScenarios({
    label: "mysql",
    store: () => createDrizzleMySqlWebhookStore(drizzle(pool) as never),
    jobs: () => (jobStore ??= new DrizzleMySqlJobStore(pool, { executionHistory: "required" })),
    persistence: () => (persistence ??= createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry: new DrizzleMySqlEntityRegistry() })),
    auditSinkFactory: () => createDrizzleMySqlAuditSinkFactory(auditTable) as never,
    idempotency: () => createDrizzleMySqlIdempotencyStore<unknown>(drizzle(pool) as never, crudIdempotencyTable("wh_idempotency")),
    auditRows: async (action, id) => Number(((await pool.query("SELECT COUNT(*) AS n FROM admin_audit WHERE action = ? AND resource_id = ?", [action, id]))[0] as { n: number }[])[0]!.n),
  })
})
