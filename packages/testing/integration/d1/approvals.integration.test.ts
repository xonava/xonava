import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleAuditSinkFactory, createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerD1ApprovalEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { APPROVAL_CONTRACT_ORDER, runApprovalContractTests } from "../../src/contracts/approvals.js"
import { openBareD1 } from "./database.js"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"

const tables = createD1FrameworkSchema()
const orders = sqliteTable("approval_contract_orders", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), amount: integer("amount").notNull(), version: integer("version").notNull() })

// D1 has no interactive transactions: every run here commits as one atomic batch.
runApprovalContractTests({
  label: "D1",
  interleaves: true,
  async setup() {
    const fixture = await openBareD1()
    const db = fixture.db
    await applyShippedD1Migrations(db)
    await db.exec("CREATE TABLE approval_contract_orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, amount INTEGER NOT NULL, version INTEGER NOT NULL)")
    const registry = registerD1ApprovalEntities(new DrizzleEntityRegistry(), tables).register(APPROVAL_CONTRACT_ORDER, orders, { id: orders.id, tenantId: orders.tenantId, amount: orders.amount, version: orders.version })
    return {
      persistence: createDrizzlePersistenceProvider({ db: drizzle(db as never), registry, auditTable: tables.auditRecords, mutationAssertionTable: tables.idempotencyAssertions } as never),
      auditSinkFactory: createDrizzleAuditSinkFactory(tables.auditRecords),
      reset: async () => { for (const table of ["approval_decisions", "approval_proposals", "approval_contract_orders", "audit_records"]) await db.exec(`DELETE FROM ${table}`) },
      audit: async () => (await db.prepare("SELECT action, metadata FROM audit_records").all<{ action: string; metadata: unknown }>()).results,
      close: fixture.close,
    }
  },
})
