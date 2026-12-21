import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { listTotalsDescriptor } from "../shared/listTotals.js"
import { defineUpdatePinnedSuite } from "../shared/updatePinnedStatements.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("up_items", { id: text("id").primaryKey(), grp: text("grp").notNull(), rank: integer("rank").notNull() })
let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
const statements: string[] = []

beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE up_items (id TEXT PRIMARY KEY, grp TEXT NOT NULL, rank INTEGER NOT NULL)")
  const registry = new DrizzleEntityRegistry().register(listTotalsDescriptor, items, { id: items.id, grp: items.grp, rank: items.rank })
  provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never, { logger: { logQuery: (sql) => { statements.push(sql) } } }), registry } as never)
})
afterAll(async () => { await fixture.close() })

defineUpdatePinnedSuite("D1", { provider: () => provider, statements: () => statements, reset: () => { statements.length = 0 } })
