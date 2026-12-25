import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { bigint, integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzleAuditSinkFactory, createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerPgApprovalEntities } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { APPROVAL_CONTRACT_ORDER, runApprovalContractTests } from "../../src/contracts/approvals.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "df_approvals"
const tables = createPgFrameworkSchema({ schema: SCHEMA })
const orders = pgSchema(SCHEMA).table("approval_contract_orders", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), amount: integer("amount").notNull(), version: bigint("version", { mode: "number" }).notNull() })

runApprovalContractTests({
  label: "PostgreSQL",
  interleaves: true,
  async setup() {
    const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await applyShippedPgMigrations(pool, SCHEMA, ["approvals", "audit"])
    await pool.query(`CREATE TABLE ${SCHEMA}.approval_contract_orders (id text PRIMARY KEY, tenant_id text NOT NULL, amount integer NOT NULL, version bigint NOT NULL)`)
    const registry = registerPgApprovalEntities(new DrizzleEntityRegistry(), tables).register(APPROVAL_CONTRACT_ORDER, orders, { id: orders.id, tenantId: orders.tenantId, amount: orders.amount, version: orders.version })
    return {
      persistence: createDrizzlePersistenceProvider({ db: drizzle(pool), registry, auditTable: tables.auditRecords }),
      auditSinkFactory: createDrizzleAuditSinkFactory(tables.auditRecords),
      reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.approval_decisions, ${SCHEMA}.approval_proposals, ${SCHEMA}.approval_contract_orders, ${SCHEMA}.audit_records`) },
      audit: async () => (await pool.query<{ action: string; metadata: unknown }>(`SELECT action, metadata FROM ${SCHEMA}.audit_records`)).rows,
      close: async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() },
    }
  },
})
