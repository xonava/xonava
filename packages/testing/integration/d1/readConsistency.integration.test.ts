import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, d1DatasourceCapabilities, d1ReadSource, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { assertDatasourceReadCapabilities, type EntityDescriptor, type RepositoryReadSource } from "@xonava/core/persistence"
import { runReadConsistencyContractTests } from "../../src/contracts/read-consistency.js"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("rc_items", { id: text("id").primaryKey(), name: text("name").notNull(), version: integer("version").notNull() })
const descriptor: EntityDescriptor<Record<string, unknown>> = {
  name: "RcItem",
  primaryKey: "id",
  fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "integer" } },
}
let fixture: D1Fixture
let registry: DrizzleEntityRegistry
beforeAll(async () => {
  fixture = await openD1Fixture()
  await fixture.db.exec("CREATE TABLE rc_items (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL)")
  registry = new DrizzleEntityRegistry().register(descriptor as never, items, { id: items.id, name: items.name, version: items.version } as never)
})
afterAll(async () => { await fixture.close() })

runReadConsistencyContractTests("D1", {
  provider: (readSource?: RepositoryReadSource) => createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, ...(readSource ? { readSource } : {}) } as never),
  descriptor,
  idField: "id",
  row: (id) => ({ id, name: "n", version: 1 }),
  interactiveTransactions: false,
})

describe("D1 declares what it can prove", () => {
  it("proves everything but transaction: one source, no interactive transaction", () => {
    expect(d1ReadSource().proves).toEqual(["strong", "session", "eventual", "bounded-stale"])
    expect(d1ReadSource().topology).toBe("primary")
    expect(d1DatasourceCapabilities().readConsistency).toEqual(["strong", "session", "eventual", "bounded-stale"])
    expect(assertDatasourceReadCapabilities(d1DatasourceCapabilities(), undefined)).toBe("primary")
  })
  it("a provider configured with d1ReadSource serves those classes from its one database", async () => {
    const provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, readSource: d1ReadSource() } as never)
    await provider.repository<Record<string, unknown>>(descriptor as never).insert({ id: "d1-only", name: "n", version: 1 })
    for (const consistency of ["strong", "session", "eventual", { class: "bounded-stale", maxLagMs: 0 }] as const) {
      const page = await provider.repository<Record<string, unknown>>(descriptor as never).findMany({ consistency })
      expect(page.rows.some(row => row.id === "d1-only")).toBe(true)
    }
  })
})
