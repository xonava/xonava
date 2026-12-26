import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleD1IdempotencyStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { defineCrudClientSuite } from "../shared/crudClientSuite.js"
import { defineCustomEndpointsSuite } from "../shared/customEndpoints.js"
import { widgetDescriptor } from "../shared/crudOpenApi.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const { idempotencyReceipts, idempotencyAssertions } = createD1FrameworkSchema()
const widgets = sqliteTable("cc_widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), quantity: integer("quantity").notNull(), active: integer("active", { mode: "boolean" }).notNull(), note: text("note"), version: integer("version").notNull() })

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
let store: ReturnType<typeof createDrizzleD1IdempotencyStore<unknown>>

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE cc_widgets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, quantity INTEGER NOT NULL, active INTEGER NOT NULL, note TEXT, version INTEGER NOT NULL)")
  const db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry().register(widgetDescriptor, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, status: widgets.status, quantity: widgets.quantity, active: widgets.active, note: widgets.note, version: widgets.version })
  store = createDrizzleD1IdempotencyStore<unknown>(db as never, idempotencyReceipts) as never
  provider = createDrizzlePersistenceProvider({ db, registry, idempotencyTable: idempotencyReceipts, idempotencyAssertionTable: idempotencyAssertions, mutationAssertionTable: idempotencyAssertions } as never)
})
afterAll(async () => { await fixture?.close() })

defineCrudClientSuite("D1", { provider: () => provider, idempotencyPort: () => store })
defineCustomEndpointsSuite("D1", { provider: () => provider, idempotencyPort: () => store })
