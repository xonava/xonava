import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import type { RepositoryReadSource } from "@xonava/core/persistence"
import { defineCrudHttpReadConsistencySuite, rcDescriptor, rcNoteDescriptor } from "../shared/crudHttpReadConsistency.js"
import { pgCertificationUrl } from "./database.js"

const widgets = pgTable("rch_widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
const notes = pgTable("rch_notes", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), widgetId: text("widget_id").notNull(), body: text("body").notNull(), version: integer("version").notNull() })
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const db = drizzle(pool)
const registry = new DrizzleEntityRegistry().register(rcDescriptor as never, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, version: widgets.version } as never)
  .register(rcNoteDescriptor as never, notes, { id: notes.id, tenantId: notes.tenantId, widgetId: notes.widgetId, body: notes.body, version: notes.version } as never)
beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS rch_notes")
  await pool.query("DROP TABLE IF EXISTS rch_widgets")
  await pool.query("CREATE TABLE rch_notes (id text PRIMARY KEY, tenant_id text NOT NULL, widget_id text NOT NULL, body text NOT NULL, version integer NOT NULL)")
  await pool.query("CREATE TABLE rch_widgets (id text PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL, version integer NOT NULL)")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS rch_notes"); await pool.query("DROP TABLE IF EXISTS rch_widgets"); await pool.end() })

defineCrudHttpReadConsistencySuite("PostgreSQL", {
  provider: (readSource?: RepositoryReadSource) => createDrizzlePersistenceProvider({ db: db as never, registry, ...(readSource ? { readSource } : {}) }),
  replicas: true,
})
