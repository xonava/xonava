import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, defineDrizzleEntity, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { DDE_ENTITY, ddeOptions, defineDrizzleEntityCrudSuite } from "../shared/defineDrizzleEntity.js"
import { pgCertificationUrl } from "./database.js"

// Own schema: other suites use the same server concurrently.
const SCHEMA = "define_drizzle_entity_it"
const items = pgSchema(SCHEMA).table("items", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  note: text("note"),
  priority: integer("priority").notNull().default(0),
  version: integer("version").notNull(),
})

const registry = new DrizzleEntityRegistry()
const { definition } = defineDrizzleEntity(items, { ...ddeOptions, registry, entity: { name: DDE_ENTITY } })

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.items(id text primary key, tenant_id text not null, name text not null, note text, priority integer not null default 0, version integer not null)`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineDrizzleEntityCrudSuite("PostgreSQL", { definition, provider: () => provider })
