import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import type { RepositoryReadSource } from "@xonava/core/persistence"
import { defineCrudHttpReadConsistencySuite, rcDescriptor } from "../shared/crudHttpReadConsistency.js"
import { pgCertificationUrl } from "./database.js"

const widgets = pgTable("rch_widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const db = drizzle(pool)
const registry = new DrizzleEntityRegistry().register(rcDescriptor as never, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, version: widgets.version } as never)
beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS rch_widgets")
  await pool.query("CREATE TABLE rch_widgets (id text PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL, version integer NOT NULL)")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS rch_widgets"); await pool.end() })

defineCrudHttpReadConsistencySuite("PostgreSQL", {
  provider: (readSource?: RepositoryReadSource) => createDrizzlePersistenceProvider({ db: db as never, registry, ...(readSource ? { readSource } : {}) }),
  replicas: true,
})
