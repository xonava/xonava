import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { getTableColumns } from "drizzle-orm"
import { integer, pgSchema, text, uniqueIndex } from "drizzle-orm/pg-core"
import { createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, createPgSession, DrizzlePgJobProgressStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { bulkItemDescriptor, defineBulkSuite } from "../shared/bulk.js"

const SCHEMA = "bulk_it"
const framework = createPgFrameworkSchema({ schema: SCHEMA })
const items = pgSchema(SCHEMA).table("items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), sku: text("sku").notNull(), name: text("name").notNull(), qty: integer("qty").notNull(), secret: text("secret"), owner: text("owner").notNull(), version: integer("version").notNull().default(1) }, (table) => [uniqueIndex("bulk_items_sku").on(table.tenantId, table.sku)])
const registry = { get: (name: string) => name === bulkItemDescriptor.name ? { table: items, columnMap: getTableColumns(items) } : undefined }
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
const db = drizzle(pool)
const provider = createDrizzlePersistenceProvider({ db, registry: registry as never })
const jobs = createDrizzleJobStore(createPgSession(db as never), { jobsTable: framework.jobs, executionsTable: framework.jobExecutions, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(framework.jobs) as never, executions: getTableColumns(framework.jobExecutions) as never } })
const progress = new DrizzlePgJobProgressStore(pool, { schema: SCHEMA, jobsTable: "jobs", jobColumns: getTableColumns(framework.jobs) as never })
const idempotency = createDrizzlePgIdempotencyStore<unknown>(db as never, framework.idempotencyReceipts as never)

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await applyShippedPgMigrations(pool, SCHEMA)
  await pool.query(`CREATE TABLE ${SCHEMA}.items(id text primary key, tenant_id text not null, sku text not null, name text not null, qty int not null, secret text, owner text not null, version int not null default 1, unique(tenant_id, sku))`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineBulkSuite("PostgreSQL", {
  provider: () => provider,
  idempotencyPort: (() => idempotency) as never,
  jobs: () => jobs,
  progress: () => progress,
  reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.items, ${SCHEMA}.job_progress, ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.idempotency_receipts CASCADE`) },
})
