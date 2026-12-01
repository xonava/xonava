import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { defineCrudOpenApiSuite } from "../shared/crudOpenApiSuite.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "crud_openapi_it"
const schema = pgSchema(SCHEMA)
const widgets = schema.table("widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), quantity: integer("quantity").notNull(), active: boolean("active").notNull(), note: text("note"), version: integer("version").notNull() })
const registry = { get: (name: string) => name === "widget" ? { table: widgets, columnMap: { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, status: widgets.status, quantity: widgets.quantity, active: widgets.active, note: widgets.note, version: widgets.version } } : undefined }

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.widgets(id text primary key, tenant_id text not null, name text not null, status text not null, quantity int not null, active boolean not null, note text, version int not null)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

// Idempotency keys are accepted without replay: the replay behaviour has its own suites, and this one holds the document to the handlers.
defineCrudOpenApiSuite("PostgreSQL", { provider: () => provider })
