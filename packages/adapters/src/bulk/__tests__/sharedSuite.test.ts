import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleD1IdempotencyStore, createDrizzleJobStore, createDrizzlePersistenceProvider, DrizzleD1JobProgressStore, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { applyShippedD1Migrations } from "../../../../testing/integration/d1/frameworkMigrations.js"
import { bulkItemDescriptor, defineBulkSuite } from "../../../../testing/integration/shared/bulk.js"
import { createFakeD1, type FakeD1 } from "../../__tests__/support/fakeD1"

/** The contract of the integration suites, on an in-process SQLite behind the D1 binding, so that it guards every unit run. */
const framework = createD1FrameworkSchema()
const items = sqliteTable("bulk_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), sku: text("sku").notNull(), name: text("name").notNull(), qty: integer("qty").notNull(), secret: text("secret"), owner: text("owner").notNull(), version: integer("version").notNull().default(1) })

let d1: FakeD1 | undefined
const db = () => drizzle(d1 as never)

defineBulkSuite("SQLite", {
  provider: () => createDrizzlePersistenceProvider({
    db: db(), registry: new DrizzleEntityRegistry().register(bulkItemDescriptor, items, getTableColumns(items) as never), idempotencyTable: framework.idempotencyReceipts,
    idempotencyAssertionTable: framework.idempotencyAssertions, mutationAssertionTable: framework.idempotencyAssertions, auditTable: framework.auditRecords,
  } as never),
  idempotencyPort: (() => createDrizzleD1IdempotencyStore<unknown>(db() as never, framework.idempotencyReceipts)) as never,
  jobs: () => createDrizzleJobStore(createDrizzleD1Adapter(db() as never).repository, { jobsTable: framework.jobs, executionsTable: framework.jobExecutions, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(framework.jobs) as never, executions: getTableColumns(framework.jobExecutions) as never } }),
  progress: () => new DrizzleD1JobProgressStore(d1 as never, { jobColumns: getTableColumns(framework.jobs) as never }),
  reset: async () => {
    // Emptied in place: the stores an app already holds stay bound to this database.
    if (d1 !== undefined) {
      for (const table of ["bulk_items", "job_progress", "job_executions", "jobs", "idempotency_receipts", "idempotency_assertions", "audit_records"]) await d1.prepare(`DELETE FROM ${table}`).run()
      return
    }
    d1 = createFakeD1()
    await applyShippedD1Migrations(d1 as never)
    await d1.exec("CREATE TABLE bulk_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, secret TEXT, owner TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1)")
    await d1.exec("CREATE UNIQUE INDEX bulk_items_sku ON bulk_items (tenant_id, sku)")
  },
})
