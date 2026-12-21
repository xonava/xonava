import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { sql } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { defineWriteResponseParitySuite, writeParityDescriptor } from "../shared/writeResponseParity.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("wrp_items", {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), ownerId: text("owner_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull(),
  // Drizzle inserts NULL for an omitted SQLite column, so the database-filled values are declared as column defaults (the clock one is a SQL expression) and a generated column.
  status: text("status").notNull().default("new"), createdAt: text("created_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`), upperName: text("upper_name").generatedAlwaysAs(sql`upper(name)`, { mode: "stored" }), version: integer("version").notNull().default(1),
})
let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>

beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE wrp_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), upper_name TEXT GENERATED ALWAYS AS (upper(name)) STORED, version INTEGER NOT NULL DEFAULT 1)")
  const registry = new DrizzleEntityRegistry().register(writeParityDescriptor, items, { id: items.id, tenantId: items.tenantId, ownerId: items.ownerId, name: items.name, secret: items.secret, status: items.status, createdAt: items.createdAt, upperName: items.upperName, version: items.version })
  provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry } as never)
})
afterAll(async () => { await fixture.close() })

defineWriteResponseParitySuite("D1", { provider: () => provider })
