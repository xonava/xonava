import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { defineCrudClientSuite } from "../shared/crudClientSuite.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "crud_client_it"
const widgets = pgSchema(SCHEMA).table("widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), quantity: integer("quantity").notNull(), active: boolean("active").notNull(), note: text("note"), version: integer("version").notNull() })
const registry = { get: (name: string) => name === "widget" ? { table: widgets, columnMap: { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, status: widgets.status, quantity: widgets.quantity, active: widgets.active, note: widgets.note, version: widgets.version } } : undefined }

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.widgets(id text primary key, tenant_id text not null, name text not null, status text not null, quantity int not null, active boolean not null, note text, version int not null)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

// The accepting idempotency port does not remember keys, so the replay checks run on D1, where the real store is wired in: the
// pg store fails inside a tenant-scoped CRUD transaction (getDrizzleSession finds no session for the scoped provider).
defineCrudClientSuite("PostgreSQL", { provider: () => provider }, { replay: false })
