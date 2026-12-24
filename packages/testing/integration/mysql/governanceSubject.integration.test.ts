import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import {
  createDrizzleMySqlAuditChain, createDrizzleMySqlGovernanceRequestStore, createDrizzleMySqlGovernanceScrubber, registerMySqlGovernanceEntities, createDrizzleMySqlLegalHoldStore, createDrizzleMySqlPersistenceProvider, createDrizzleMySqlSubjectKeyStore, DrizzleMySqlEntityRegistry,
} from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { CARTS, ORDERS, registerGovernanceSubjectTests, type SubjectHarness } from "../shared/governanceSubject.js"

const DATABASE = uniqueMySqlDatabase("subject")
const tables = createMySqlFrameworkSchema()
const id = (name: string) => varchar(name, { length: 100 })
const orders = mysqlTable("gov_orders", { id: id("id").primaryKey(), tenantId: id("tenant_id").notNull(), customerId: id("customer_id").notNull(), email: text("email").notNull(), note: text("note"), secret: text("secret") })
const carts = mysqlTable("gov_carts", { id: id("id").primaryKey(), tenantId: id("tenant_id").notNull(), customerId: id("customer_id").notNull(), label: text("label"), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull() })
const invoices = mysqlTable("gov_invoices", { id: id("id").primaryKey(), cartId: id("cart_id").notNull() })

describe("MySQL subject export, erasure and retention", () => {
  let pool: Pool
  let harness: SubjectHarness
  beforeAll(async () => {
    const admin = mysqlPoolFor(new URL(mysqlCertificationUrl()).pathname.slice(1))
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    await applyShippedMySqlMigrations(pool)
    await pool.query("CREATE TABLE gov_orders (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, customer_id VARCHAR(100) NOT NULL, email TEXT NOT NULL, note TEXT, secret TEXT)")
    await pool.query("CREATE TABLE gov_carts (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, customer_id VARCHAR(100) NOT NULL, label TEXT, created_at DATETIME(3) NOT NULL)")
    await pool.query("CREATE TABLE gov_invoices (id VARCHAR(100) PRIMARY KEY, cart_id VARCHAR(100) NOT NULL, FOREIGN KEY (cart_id) REFERENCES gov_carts(id))")
    const db = drizzle(pool)
    const registry = new DrizzleMySqlEntityRegistry()
    registry.register(ORDERS, orders, getTableColumns(orders) as never)
    registry.register(CARTS, carts, getTableColumns(carts) as never)
    registerMySqlGovernanceEntities(registry, tables)
    const inserts = { idempotency: tables.idempotency, outbox: tables.outbox, jobs: tables.jobs, temporalRevisions: tables.temporalRevisions, invoices }
    const names = async () => ((await pool.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [DATABASE]))[0] as { name: string }[]).map((row) => `\`${row.name}\``)
    harness = {
      dialect: "mysql",
      provider: (sealer) => createDrizzleMySqlPersistenceProvider({ db: db as never, registry, auditTable: tables.audit, auditSealer: sealer } as never),
      holds: createDrizzleMySqlLegalHoldStore(db, tables.governanceHolds),
      requests: createDrizzleMySqlGovernanceRequestStore(db, tables.governanceRequests),
      keys: createDrizzleMySqlSubjectKeyStore(db, tables.governanceSubjectKeys),
      scrubber: (auditKeyring) => createDrizzleMySqlGovernanceScrubber(db, { audit: tables.audit, outbox: tables.outbox, idempotency: tables.idempotency, jobs: tables.jobs, temporalHeads: tables.temporalHeads, temporalRevisions: tables.temporalRevisions, temporalSnapshots: tables.temporalSnapshots }, { auditKeyring }),
      chain: (keyring) => createDrizzleMySqlAuditChain({ db: db as never, table: tables.audit, markers: tables.auditChainMarkers, keyring }),
      insert: async (table, row) => { await db.insert(inserts[table]).values(row as never) },
      dump: async () => JSON.stringify(await Promise.all((await names()).map(async (name) => (await pool.query(`SELECT * FROM ${name}`))[0]))),
      reset: async () => {
        const all = (await names()).filter((name) => !/schema_version|governance_gate|gov_invoices|gov_carts/.test(name))
        for (const name of ["`gov_invoices`", "`gov_carts`", ...all]) await pool.query(`DELETE FROM ${name}`)
      },
    }
  }, 120_000)
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })
  registerGovernanceSubjectTests(() => harness)
})
