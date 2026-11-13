import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, defineDrizzleEntity, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { DDE_ENTITY, ddeOptions, defineDrizzleEntityCrudSuite } from "../shared/defineDrizzleEntity.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("dde_items", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  note: text("note"),
  priority: integer("priority").notNull().default(0),
  version: integer("version").notNull(),
})
// D1 applies a conditional update as an atomic batch and fences it with this assertion table.
const assertions = sqliteTable("dde_assertions", { expectedAffectedRows: integer("expected_affected_rows"), actualAffectedRows: integer("actual_affected_rows") })

const registry = new DrizzleEntityRegistry()
const { definition } = defineDrizzleEntity(items, { ...ddeOptions, registry, entity: { name: DDE_ENTITY } })

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>

beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE dde_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, note TEXT, priority INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL)")
  await fixture.db.exec("CREATE TABLE dde_assertions (expected_affected_rows INTEGER, actual_affected_rows INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows))")
  provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, mutationAssertionTable: assertions } as never)
})
afterAll(async () => { await fixture.close() })

defineDrizzleEntityCrudSuite("D1", { definition, provider: () => provider })
