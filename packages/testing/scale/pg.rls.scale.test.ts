import { performance } from "node:perf_hooks"
import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { afterAll, beforeAll } from "vitest"
import { Predicate, buildActionScope, createAbacBundle, defineAbacModule, type AbacPolicy } from "@xonava/core/domain"
import type { PersistenceProvider, VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, createPgFullTextSearchPort, definePgRowSecurity, pgFullTextIndexSql, pgPrefixSearchIndexSql, type PgRowSecurityClaims } from "@xonava/adapters/drizzle-pg"
import { fullScansOf, readPgPlan } from "@xonava/adapters/cli"
import { APP_ROLE, OWNER_ROLE, SIGNING_KEY, ensureRoles, resetSchema, roleUrl } from "../integration/pg/rowSecurity.fixture.js"
import { pgCertificationUrl } from "../integration/pg/database.js"
import { recordPgPool } from "./recorders.js"
import { scaleSizes } from "./scenarios.js"
import { defineScaleSuite, type PlanVerdict, type ScaleScenario, type ScaleStatement } from "./scaleSuite.js"

/**
 * The repository's hot reads and writes with row level security on: every statement is planned as the application role, with the
 * policies applied, and each operation is timed against the same call by a role that bypasses them. The difference is the policies,
 * the transaction and the signed context each call outside a transaction needs.
 *
 * The full-text match operator is not leakproof, so under row security PostgreSQL does not use the GIN index for it: the plan reads the
 * rows the policy admits and filters them. That is bounded here because the policy is narrow; a policy admitting a whole tenant would
 * read the whole tenant.
 */
const SCHEMA = "scale_rls_it"
const rows = scaleSizes().items
const items = pgSchema(SCHEMA).table("items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), ownerId: text("owner_id").notNull(), grp: text("grp").notNull(), seq: integer("seq").notNull(), name: text("name").notNull(), body: text("body").notNull(), version: integer("version").notNull() })
type Item = { id: string; tenantId: string; ownerId: string; grp: string; seq: number; name: string; body: string; version: number }
const columnMap = { id: items.id, tenantId: items.tenantId, ownerId: items.ownerId, grp: items.grp, seq: items.seq, name: items.name, body: items.body, version: items.version }
const descriptor: VersionedEntityDescriptor<Item> = { name: "item", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, ownerId: { type: "string" }, grp: { type: "string" }, seq: { type: "number" }, name: { type: "string" }, body: { type: "string" }, version: { type: "number" } } }
const entity = { definition: { name: "item" }, table: items, columnMap }
const catalog = defineAbacModule({ moduleKey: "scale.rls", actions: ["read", "create", "update", "delete"], capabilities: [], fields: { ownerId: { key: "ownerId", type: "identifier", operators: ["equals"] } } })
const policies: AbacPolicy[] = [{
  source: { policyId: "own", scopeType: "tenant_default" }, moduleKey: "scale.rls", effect: "allow", priority: 0,
  payload: { actions: ["read", "create", "update", "delete"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { version: 1, read: [], write: [] } } as never,
}]
const rowSecurity = definePgRowSecurity({ appRole: APP_ROLE, signingKey: SIGNING_KEY, tables: [{ entity: { name: "item", tenantField: "tenantId", fields: Object.fromEntries(Object.keys(columnMap).map((name) => [name, {}])) }, table: items, columnMap, catalog, actions: { select: "read", insert: "create", update: "update", delete: "delete" } }] })

const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const owner = new pg.Pool({ connectionString: roleUrl(OWNER_ROLE), max: 1 })
const app = new pg.Pool({ connectionString: roleUrl(APP_ROLE), max: 2 })
const statements: ScaleStatement[] = []
recordPgPool(app, statements)

/** One caller: 100 of each tenant's owners hold `rows / 1000` rows each. */
const claims = async (): Promise<PgRowSecurityClaims> => ({ scope: { kind: "tenant", tenantId: "t3" }, bundles: [await bundle()] })
const bundle = () => createAbacBundle({ provider: { resolve: async () => policies }, mode: "tenant", moduleKey: "scale.rls", context: { userId: "u7", tenantId: "t3" }, catalog })
const registry = { get: () => entity }
const secured = createDrizzlePersistenceProvider({ db: drizzle(app), registry, rowSecurity: rowSecurity.session(claims) })
/** The certification user is a superuser, so this is the same application code with no policies and no context. */
const bypassing = createDrizzlePersistenceProvider({ db: drizzle(admin), registry })

beforeAll(async () => {
  await ensureRoles(admin)
  await resetSchema(admin, SCHEMA)
  await owner.query(`CREATE TABLE ${SCHEMA}.items (id text PRIMARY KEY, tenant_id text NOT NULL, owner_id text NOT NULL, grp text NOT NULL, seq int NOT NULL, name text NOT NULL, body text NOT NULL, version int NOT NULL)`)
  await owner.query(`INSERT INTO ${SCHEMA}.items SELECT 'it-' || lpad(i::text, 9, '0'), 't' || (i % 10), 'u' || ((i / 10) % 100), 'g' || ((i / 1000) % 20), i, 'nm' || lpad(i::text, 8, '0'), 'lorem word' || lpad((i % 5000)::text, 4, '0'), 1 FROM generate_series(1, ${rows}) AS g(i)`)
  await owner.query(`CREATE INDEX ON ${SCHEMA}.items (tenant_id, owner_id, seq, id); CREATE INDEX ON ${SCHEMA}.items (tenant_id, owner_id, name)`)
  for (const statement of [...pgPrefixSearchIndexSql(entity as never, { fields: ["name"], schema: SCHEMA } as never), ...pgFullTextIndexSql(entity, { fields: ["body"], schema: SCHEMA } as never)]) await owner.query(statement)
  await owner.query(rowSecurity.generate(policies).sql)
  await rowSecurity.installSigningKey(owner)
  await admin.query(`ANALYZE ${SCHEMA}.items`)
})
afterAll(async () => {
  process.stdout.write(`row security cost at ${rows} rows (median ms of ${ITERATIONS}, without -> with):\n${costs.join("\n")}\nplans:\n${Object.entries(plans).map(([name, used]) => `  ${name}:\n    ${used.join("\n    ")}`).join("\n")}\n`)
  if (!process.env.SCALE_KEEP) await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; DROP SCHEMA IF EXISTS xonava_rls CASCADE`)
  await Promise.all([admin.end(), owner.end(), app.end()])
})

type PlanNode = { "Node Type": string; "Index Name"?: string; "Relation Name"?: string; "Actual Rows"?: number; "Rows Removed by Filter"?: number; Plans?: PlanNode[] }
const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)]
const plans: Record<string, string[]> = {}
let current = ""
async function explain(statement: ScaleStatement): Promise<PlanVerdict> {
  const client = await app.connect()
  try {
    await client.query("BEGIN")
    // The provider's own context function, run on this connection's open transaction.
    await rowSecurity.session(claims).apply(drizzle(client) as never)
    const result = await client.query({ text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`, values: [...statement.params] })
    const plan = readPgPlan(result.rows)
    const nodes = flatten((result.rows[0]["QUERY PLAN"] as [{ Plan: PlanNode }])[0].Plan)
    plans[current] = [...(plans[current] ?? []), nodes.filter((node) => node["Index Name"] !== undefined || node["Relation Name"] !== undefined).map((node) => `${node["Node Type"]} ${node["Index Name"] ?? ""} rows=${node["Actual Rows"]} removed=${node["Rows Removed by Filter"] ?? 0}`).join("; ")]
    // An index used only for the tenant would still "use an index": bound the rows the plan read and threw away as well.
    const thrownAway = nodes.filter((node) => (node["Rows Removed by Filter"] ?? 0) > 1_000).map((node) => `${node["Node Type"]} removed ${node["Rows Removed by Filter"]} rows`)
    return { fullScans: [...fullScansOf(plan.accesses, { tables: new Set(["items"]), bounded: false }).map((access) => access.label), ...thrownAway], plan: plan.text }
  } finally { await client.query("ROLLBACK"); client.release() }
}

const ITERATIONS = 100
const costs: string[] = []
async function median(work: () => Promise<unknown>): Promise<number> {
  const times: number[] = []
  for (let i = 0; i < ITERATIONS + 5; i += 1) { const start = performance.now(); await work(); times.push(performance.now() - start) }
  return times.slice(5).sort((a, b) => a - b)[ITERATIONS >> 1]!
}

const mine = async () => Predicate.and(Predicate.eq("tenantId", "t3"), buildActionScope({ bundle: await bundle(), action: "read" }).filter)
/** A row of the caller: tenant t3 is `i % 10 = 3`, owner u7 is `(i / 10) % 100 = 7`. */
const MINE = "it-000000073"

type Operation = (provider: PersistenceProvider) => Promise<unknown>
const repo = (provider: PersistenceProvider) => provider.repository(descriptor)
const expectRows = (found: readonly unknown[], least: number) => { if (found.length < least) throw new Error(`expected at least ${least} rows, found ${found.length}`) }
const operations: ReadonlyArray<{ name: string; run: Operation }> = [
  { name: "point read", run: async (p) => expectRows([await repo(p).findById(MINE)].filter(Boolean), 1) },
  { name: "cursor page, first and next", run: async (p) => {
    const sort = [{ field: "seq", direction: "asc" as const }, { field: "id", direction: "asc" as const }]
    const first = (await repo(p).findMany({ filter: await mine(), sort, pagination: { kind: "cursor", direction: "after", limit: 25 } })).rows
    const last = first.at(-1)!
    expectRows((await repo(p).findMany({ filter: await mine(), sort, pagination: { kind: "cursor", direction: "after", values: [last.seq, last.id], limit: 25 } })).rows, 25)
  } },
  { name: "offset page with exact count", run: async (p) => expectRows((await repo(p).findMany({ filter: await mine(), sort: [{ field: "seq", direction: "asc" }], pagination: { kind: "offset", page: 2, pageSize: 25, includeTotal: true } })).rows, 25) },
  { name: "a read that forgot the owner filter", run: async (p) => expectRows((await repo(p).findMany({ filter: Predicate.eq("tenantId", "t3"), sort: [{ field: "seq", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 25 } })).rows, 25) },
  { name: "update with optimistic concurrency", run: async (p) => {
    const found = (await repo(p).findById(MINE))!
    await repo(p).update(MINE, { grp: found.grp }, { optimisticConcurrency: { expectedVersion: found.version } })
  } },
  { name: "full-text search", run: async (p) => {
    const search = (db: unknown) => createPgFullTextSearchPort(db as never, entity as never, { portKey: "items", fields: ["body"], tenantField: "tenantId" }).search({ scope: { kind: "tenant", tenantId: "t3" }, text: "word0073", fields: ["body"], limit: 20, consistency: "strong" } as never)
    await (p === secured ? rowSecurity.transaction(drizzle(app), await claims(), search) : search(drizzle(admin)))
  } },
]

const scenarios: ScaleScenario[] = operations.map((operation) => ({
  name: `with row security: ${operation.name}`, touches: /items/i, rowsReadBudget: 0, allowIndexWalk: true,
  run: async () => {
    current = operation.name
    const without = await median(() => operation.run(bypassing))
    const withPolicies = await median(() => operation.run(secured))
    costs.push(`  ${operation.name}: ${without.toFixed(2)} -> ${withPolicies.toFixed(2)}`)
    statements.length = 0
    await operation.run(secured)
  },
}))
/** The transaction's own statements are not the operation's. */
defineScaleSuite({ label: "pg", recorded: () => statements.filter((statement) => !/set_config|pg_backend_pid/.test(statement.sql)), clear: () => { statements.length = 0 }, explain }, scenarios, rows)
