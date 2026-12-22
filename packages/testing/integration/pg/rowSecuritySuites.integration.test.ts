import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createAbacBundle, defineAbacModule, type AbacModuleCatalog, type AbacPolicy } from "@xonava/core/domain"
import { createDrizzlePersistenceProvider, definePgRowSecurity, type PgRowSecurityTable } from "@xonava/adapters/drizzle-pg"
import { applicationIncludeSeed, authorDescriptor, bookDescriptor, defineIncludeSuite, entryDescriptor, includeSeed, shelfDescriptor } from "../shared/includes.js"
import { defineListTotalsSuite, LIST_TOTALS_ENTITY } from "../shared/listTotals.js"
import { TENANT } from "../shared/crudOpenApi.js"
import { runRepositoryContractTests } from "../../src/repository-contracts.js"
import { APP_ROLE, MAINTENANCE_ROLE, OWNER_ROLE, SIGNING_KEY, ensureRoles, resetSchema, roleUrl } from "./rowSecurity.fixture.js"
import { pgCertificationUrl } from "./database.js"

/**
 * The repository suites every PostgreSQL application relies on, run unchanged with row security on: the provider connects as the
 * application role, so each repository call runs under the generated policies. The policies allow everything, so what is proven is
 * that row security changes no answer (and, for the tables with a tenant column, that the tenant clause admits the tenant's rows).
 */
const SCHEMA = "rls_suites_it"
const s = pgSchema(SCHEMA)
const authors = s.table("authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })
const books = s.table("books", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), deletedAt: timestamp("deleted_at", { withTimezone: true }), version: integer("version").notNull() })
const shelves = s.table("shelves", { id: text("id").primaryKey(), appId: text("app_id").notNull(), name: text("name").notNull() })
const entries = s.table("entries", { id: text("id").primaryKey(), appId: text("app_id").notNull(), shelfId: text("shelf_id").notNull(), authorId: text("author_id").notNull(), label: text("label").notNull() })
const items = s.table("items", { id: text("id").primaryKey(), grp: text("grp").notNull(), rank: integer("rank").notNull() })
const contract = s.table("contract_rows", { id: text("id").primaryKey(), name: text("name").notNull(), value: integer("value").notNull(), tenantId: text("tenant_id"), version: integer("version").notNull().default(1) })

const mapping = {
  [authorDescriptor.name]: { table: authors, columnMap: { id: authors.id, tenantId: authors.tenantId, name: authors.name }, entity: authorDescriptor, moduleKey: "inc.authors" },
  [bookDescriptor.name]: { table: books, columnMap: { id: books.id, tenantId: books.tenantId, authorId: books.authorId, title: books.title, deletedAt: books.deletedAt, version: books.version }, entity: bookDescriptor, moduleKey: "inc.books" },
  [shelfDescriptor.name]: { table: shelves, columnMap: { id: shelves.id, appId: shelves.appId, name: shelves.name }, entity: shelfDescriptor, moduleKey: "inc.shelves" },
  [entryDescriptor.name]: { table: entries, columnMap: { id: entries.id, appId: entries.appId, shelfId: entries.shelfId, authorId: entries.authorId, label: entries.label }, entity: entryDescriptor, moduleKey: "inc.entries" },
  [LIST_TOTALS_ENTITY]: { table: items, columnMap: { id: items.id, grp: items.grp, rank: items.rank }, entity: { name: LIST_TOTALS_ENTITY, fields: {} }, moduleKey: "totals.items" },
  framework_contract_rows: { table: contract, columnMap: { id: contract.id, name: contract.name, value: contract.value, tenantId: contract.tenantId, version: contract.version }, entity: { name: "framework_contract_rows", fields: {} }, moduleKey: "contract.rows" },
}
const ACTIONS = ["read", "create", "update", "delete"]
const catalogs: AbacModuleCatalog[] = Object.values(mapping).map((entry) => defineAbacModule({ moduleKey: entry.moduleKey, actions: ACTIONS, capabilities: [], fields: {} }))
const allowAll = (moduleKey: string): AbacPolicy => ({
  source: { policyId: `${moduleKey}.all`, scopeType: "tenant_default" }, moduleKey, effect: "allow", priority: 0,
  payload: { actions: ACTIONS, capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { version: 1, read: [], write: [] } } as never,
})
const policies = catalogs.map((catalog) => allowAll(catalog.moduleKey))

const rowSecurity = definePgRowSecurity({
  appRole: APP_ROLE, maintenanceRole: MAINTENANCE_ROLE, signingKey: SIGNING_KEY,
  tables: Object.values(mapping).map((entry, index): PgRowSecurityTable => ({ entity: entry.entity, table: entry.table, columnMap: entry.columnMap, catalog: catalogs[index]!, actions: { select: "read", insert: "create", update: "update", delete: "delete" } })),
  onStale: (stale) => { throw new Error(`stale: ${stale.keys.join(",")}`) },
})

const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const owner = new pg.Pool({ connectionString: roleUrl(OWNER_ROLE), max: 1 })
const app = new pg.Pool({ connectionString: roleUrl(APP_ROLE), max: 6 })
const statements: string[] = []
const provider = createDrizzlePersistenceProvider({
  db: drizzle(app, { logger: { logQuery: (statement) => { if (!/set_config|pg_backend_pid/.test(statement)) statements.push(statement) } } }),
  registry: { get: (name: string) => mapping[name] as never },
  rowSecurity: rowSecurity.session(async () => ({
    scope: { kind: "tenant", tenantId: TENANT },
    bundles: await Promise.all(catalogs.map((catalog) => createAbacBundle({ provider: { resolve: async () => [allowAll(catalog.moduleKey)] }, mode: "tenant", moduleKey: catalog.moduleKey, context: { userId: "u1", tenantId: TENANT }, catalog }))),
  })),
})

beforeAll(async () => {
  await ensureRoles(admin)
  await resetSchema(admin, SCHEMA)
  await owner.query(`CREATE TABLE ${SCHEMA}.authors(id text primary key, tenant_id text not null, name text not null);
    CREATE TABLE ${SCHEMA}.books(id text primary key, tenant_id text not null, author_id text not null, title text not null, deleted_at timestamptz, version int not null);
    CREATE TABLE ${SCHEMA}.shelves(id text primary key, app_id text not null, name text not null);
    CREATE TABLE ${SCHEMA}.entries(id text primary key, app_id text not null, shelf_id text not null, author_id text not null, label text not null);
    CREATE TABLE ${SCHEMA}.items(id text primary key, grp text not null, rank int not null);
    CREATE TABLE ${SCHEMA}.contract_rows(id text primary key, name text not null, value int not null, tenant_id text, version int not null default 1)`)
  await owner.query(rowSecurity.generate(policies).sql)
  await rowSecurity.installSigningKey(owner)
  // Seeded past row security, by the certification superuser.
  for (const row of applicationIncludeSeed.shelves) await admin.query(`INSERT INTO ${SCHEMA}.shelves VALUES ($1,$2,$3)`, [row.id, row.appId, row.name])
  for (const row of applicationIncludeSeed.entries) await admin.query(`INSERT INTO ${SCHEMA}.entries VALUES ($1,$2,$3,$4,$5)`, [row.id, row.appId, row.shelfId, row.authorId, row.label])
  for (const row of includeSeed.authors) await admin.query(`INSERT INTO ${SCHEMA}.authors VALUES ($1,$2,$3)`, [row.id, row.tenantId, row.name])
  for (const row of includeSeed.books) await admin.query(`INSERT INTO ${SCHEMA}.books VALUES ($1,$2,$3,$4,$5,$6)`, [row.id, row.tenantId, row.authorId, row.title, row.deletedAt, row.version])
})
afterAll(async () => { await Promise.all([admin.end(), owner.end(), app.end()]) })

describe("row security is really on for these suites", () => {
  it("shows the application connection nothing outside the provider", async () => {
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.books`)).rows[0].n).toBeGreaterThan(0)
    expect((await app.query(`SELECT * FROM ${SCHEMA}.books`)).rows).toEqual([])
  })
})

defineIncludeSuite("PostgreSQL with row security", { provider: () => provider })
defineListTotalsSuite("PostgreSQL with row security", { provider: () => provider, statements: () => statements, reset: () => { statements.length = 0 } })
runRepositoryContractTests("PostgreSQL with row security", { createProvider: () => provider, beforeEach: async () => { await admin.query(`TRUNCATE ${SCHEMA}.contract_rows`) } })
