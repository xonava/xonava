import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import type { RepositoryReadSource } from "@xonava/core/persistence"
import { defineCrudHttpReadConsistencySuite, rcDescriptor } from "../shared/crudHttpReadConsistency.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const widgets = sqliteTable("rch_widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
let fixture: D1Fixture
let registry: DrizzleEntityRegistry
beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE rch_widgets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL)")
  registry = new DrizzleEntityRegistry().register(rcDescriptor as never, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, version: widgets.version } as never)
})
afterAll(async () => { await fixture.close() })

// D1 has one source: no replica to simulate. a provider left on the default proves `strong` only.
defineCrudHttpReadConsistencySuite("D1", {
  provider: (readSource?: RepositoryReadSource) => createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, ...(readSource ? { readSource } : {}) } as never),
  replicas: false,
})
