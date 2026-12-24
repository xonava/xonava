import { afterAll, beforeAll } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { bigint, mysqlTable, uniqueIndex, varchar } from "drizzle-orm/mysql-core"
import type { Pool } from "mysql2/promise"
import { createDrizzleMySqlIdempotencyStore, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, DrizzleMySqlJobProgressStore, DrizzleMySqlJobStore, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { mysqlIdempotency } from "../../fixtures/mysql/schema.js"
import { openMySqlFixture } from "./database.js"
import { bulkItemDescriptor, defineBulkSuite } from "../shared/bulk.js"

const v = (name: string, length = 255) => varchar(name, { length })
const items = mysqlTable("bulk_items", { id: v("id", 100).primaryKey(), tenantId: v("tenant_id", 100).notNull(), sku: v("sku", 100).notNull(), name: v("name").notNull(), qty: bigint("qty", { mode: "number" }).notNull(), secret: v("secret"), owner: v("owner", 100).notNull(), version: bigint("version", { mode: "number" }).notNull().default(1) }, (table) => [uniqueIndex("bulk_items_sku").on(table.tenantId, table.sku)])

let pool: Pool
let provider: ReturnType<typeof createDrizzleMySqlPersistenceProvider>
let idempotency: unknown
let jobs: DrizzleMySqlJobStore
let progress: DrizzleMySqlJobProgressStore

beforeAll(async () => {
  const fixture = await openMySqlFixture()
  pool = fixture.pool
  await pool.query("DROP TABLE IF EXISTS bulk_items")
  await pool.query("CREATE TABLE bulk_items (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, sku VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, qty BIGINT NOT NULL, secret VARCHAR(255), owner VARCHAR(100) NOT NULL, version BIGINT NOT NULL DEFAULT 1, UNIQUE KEY bulk_items_sku (tenant_id, sku)) ENGINE=InnoDB")
  const registry = new DrizzleMySqlEntityRegistry().register(bulkItemDescriptor, items, getTableColumns(items) as never)
  provider = createDrizzleMySqlPersistenceProvider({ db: fixture.db as unknown as MySqlDatabaseLike, registry })
  idempotency = createDrizzleMySqlIdempotencyStore<unknown>(fixture.db as never, mysqlIdempotency)
  jobs = new DrizzleMySqlJobStore(pool)
  progress = new DrizzleMySqlJobProgressStore(pool)
})
afterAll(async () => { await pool?.query("DROP TABLE IF EXISTS bulk_items"); await pool?.end() })

defineBulkSuite("MySQL", {
  provider: () => provider,
  idempotencyPort: (() => idempotency) as never,
  jobs: () => jobs,
  progress: () => progress,
  reset: async () => { for (const table of ["bulk_items", "job_progress", "job_executions", "jobs", "idempotency"]) await pool.query(`DELETE FROM ${table}`) },
})
