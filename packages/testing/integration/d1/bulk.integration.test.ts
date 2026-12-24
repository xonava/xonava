import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { createDrizzleD1Adapter, createDrizzleD1IdempotencyStore, createDrizzleJobStore, createDrizzlePersistenceProvider, DrizzleD1JobProgressStore, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { bulkItemDescriptor, defineBulkSuite } from "../shared/bulk.js"

const framework = createD1FrameworkSchema()
const items = sqliteTable("bulk_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), sku: text("sku").notNull(), name: text("name").notNull(), qty: integer("qty").notNull(), secret: text("secret"), owner: text("owner").notNull(), version: integer("version").notNull().default(1) }, (table) => [uniqueIndex("bulk_items_sku").on(table.tenantId, table.sku)])

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
let idempotency: unknown
let jobs: ReturnType<typeof createDrizzleJobStore>
let progress: DrizzleD1JobProgressStore

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE bulk_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, secret TEXT, owner TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1)")
  await fixture.db.exec("CREATE UNIQUE INDEX bulk_items_sku ON bulk_items (tenant_id, sku)")
  const db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry().register(bulkItemDescriptor, items, getTableColumns(items) as never)
  provider = createDrizzlePersistenceProvider({ db, registry, idempotencyTable: framework.idempotencyReceipts, idempotencyAssertionTable: framework.idempotencyAssertions, auditTable: framework.auditRecords, mutationAssertionTable: framework.idempotencyAssertions } as never)
  idempotency = createDrizzleD1IdempotencyStore<unknown>(db as never, framework.idempotencyReceipts)
  jobs = createDrizzleJobStore(createDrizzleD1Adapter(db as never).repository, { jobsTable: framework.jobs, executionsTable: framework.jobExecutions, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(framework.jobs) as never, executions: getTableColumns(framework.jobExecutions) as never } })
  progress = new DrizzleD1JobProgressStore(fixture.db as never, { jobColumns: getTableColumns(framework.jobs) as never })
})
afterAll(async () => { await fixture?.close() })

defineBulkSuite("D1", {
  provider: () => provider,
  idempotencyPort: (() => idempotency) as never,
  jobs: () => jobs,
  progress: () => progress,
  reset: async () => { for (const table of ["bulk_items", "job_progress", "job_executions", "jobs", "idempotency_receipts", "idempotency_assertions"]) await fixture.db.prepare(`DELETE FROM ${table}`).run() },
})
