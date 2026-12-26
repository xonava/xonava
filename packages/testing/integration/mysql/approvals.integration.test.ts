import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { bigint, int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, registerMySqlApprovalEntities } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { APPROVAL_CONTRACT_ORDER, runApprovalContractTests } from "../../src/contracts/approvals.js"
import { applyShippedMySqlMigrations } from "./frameworkMigrations.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"

const tables = createMySqlFrameworkSchema()
const orders = mysqlTable("approval_contract_orders", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), amount: int("amount").notNull(), version: bigint("version", { mode: "number" }).notNull() })

runApprovalContractTests({
  label: "MySQL",
  interleaves: true,
  async setup() {
    const database = uniqueMySqlDatabase("approvals")
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })
    await admin.query(`CREATE DATABASE \`${database}\``)
    const url = new URL(mysqlCertificationUrl())
    url.pathname = `/${database}`
    const pool = mysql.createPool({ uri: url.toString(), connectionLimit: 8, timezone: "Z" })
    await applyShippedMySqlMigrations(pool, ["approvals", "audit"])
    await pool.query("CREATE TABLE approval_contract_orders (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, amount INT NOT NULL, version BIGINT NOT NULL) ENGINE=InnoDB")
    const registry = registerMySqlApprovalEntities(new DrizzleMySqlEntityRegistry(), tables).register(APPROVAL_CONTRACT_ORDER, orders, { id: orders.id, tenantId: orders.tenantId, amount: orders.amount, version: orders.version })
    return {
      persistence: createDrizzleMySqlPersistenceProvider({ db: drizzle(pool), registry, auditTable: tables.audit } as never),
      auditSinkFactory: createDrizzleMySqlAuditSinkFactory(tables.audit),
      reset: async () => { for (const table of ["approval_decisions", "approval_proposals", "approval_contract_orders", "audit"]) await pool.query(`DELETE FROM ${table}`) },
      audit: async () => (await pool.query("SELECT action, metadata FROM audit"))[0] as { action: string; metadata: unknown }[],
      close: async () => { await pool.end(); await admin.query(`DROP DATABASE \`${database}\``); await admin.end() },
    }
  },
})
