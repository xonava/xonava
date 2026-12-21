import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { defineWriteResponseParitySuite, WRITE_PARITY_ENTITY } from "../shared/writeResponseParity.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "write_parity_it"
const items = pgSchema(SCHEMA).table("items", {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), ownerId: text("owner_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull(),
  status: text("status").notNull(), createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(), upperName: text("upper_name"), version: integer("version").notNull(),
})
const columnMap = { id: items.id, tenantId: items.tenantId, ownerId: items.ownerId, name: items.name, secret: items.secret, status: items.status, createdAt: items.createdAt, upperName: items.upperName, version: items.version }
const registry = { get: (name: string) => name === WRITE_PARITY_ENTITY ? { table: items, columnMap } : undefined }
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.items(id text primary key, tenant_id text not null, owner_id text not null, name text not null, secret text not null, status text not null default 'new',
  created_at timestamptz not null default clock_timestamp(), upper_name text generated always as (upper(name)) stored, version int not null default 1)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineWriteResponseParitySuite("PostgreSQL", { provider: () => provider })
