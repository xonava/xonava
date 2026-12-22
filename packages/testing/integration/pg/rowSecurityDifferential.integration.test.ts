import pg from "pg"
import { sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, date, doublePrecision, integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  Predicate, buildActionScope, createAbacBundle, defineAbacModule, enforceAbacWrite, evaluatePredicateTruth, normalizeAbacPolicy,
  type AbacContext, type AbacPolicy, type PredicateNode, type VerifiedAbacPolicyBundle,
} from "@xonava/core/domain"
import { compileDrizzlePredicate, definePgRowSecurity } from "@xonava/adapters/drizzle-pg"
import { createRng, hashSeed, scaledRuns, type Rng } from "../../../core/src/__tests__/differential/harness.js"
import { APP_ROLE, MAINTENANCE_ROLE, SIGNING_KEY, ensureRoles, resetSchema, roleUrl, OWNER_ROLE } from "./rowSecurity.fixture.js"
import { pgCertificationUrl } from "./database.js"

/**
 * Seeded differential for row security: for random policies, callers and rows, raw SQL run as the application role must return
 * exactly the rows the repository scope returns, and accept or refuse writes exactly as the application's authorization does.
 */
const SCHEMA = "rls_diff_it"
const docs = pgSchema(SCHEMA).table("docs", {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), ownerId: text("owner_id"), branch: text("branch"), title: text("title"),
  amount: doublePrecision("amount"), qty: integer("qty"), flag: boolean("flag"), due: date("due"), at: timestamp("at", { withTimezone: true, precision: 3 }), ref: uuid("ref"),
})
const columnMap = { id: docs.id, tenantId: docs.tenantId, ownerId: docs.ownerId, branch: docs.branch, title: docs.title, amount: docs.amount, qty: docs.qty, flag: docs.flag, due: docs.due, at: docs.at, ref: docs.ref }
type Row = { id: string; tenantId: string; ownerId: string | null; branch: string | null; title: string | null; amount: number | null; qty: number | null; flag: boolean | null; due: string | null; at: Date | null; ref: string | null }

const all = ["equals", "notEquals", "isNull", "isNotNull"] as const
const catalog = defineAbacModule({
  moduleKey: "rls.docs", actions: ["read", "create", "update", "delete"], capabilities: [],
  fields: {
    ownerId: { key: "ownerId", type: "identifier", operators: [...all, "in"] },
    branch: { key: "branch", type: "identifier", operators: [...all, "in"] },
    title: { key: "title", type: "string", operators: [...all, "in"] },
    amount: { key: "amount", type: "number", operators: [...all, "in", "greaterThan", "lessThan", "between"] },
    qty: { key: "qty", type: "number", operators: [...all, "in", "greaterThan", "lessThan", "greaterOrEqual", "between"] },
    flag: { key: "flag", type: "boolean", operators: [...all, "isTrue", "isFalse"] },
    due: { key: "due", type: "date", operators: [...all, "in"] },
    at: { key: "at", type: "datetime", operators: [...all] },
    ref: { key: "ref", type: "identifier", operators: [...all, "in"] },
  },
})

const UUIDS = ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"]
const IDS = ["u1", "U1", "u2", "u 1", "é", "é", "a'b", "a\\b", "%", UUIDS[0]!, UUIDS[0]!.toUpperCase()]
const TEXT = ["", "a", "A", "b", "B", "é", "é", "z", "😀", "a ", " a", "a'b", "a\\b", "%", "_", "$1", "draft"]
const NUMBERS = [-1, 0, 0.5, 1, 2, 2.5, 10]
const INTEGERS = [-1, 0, 1, 2, 10, 2147483647]
const DATES = ["1999-12-31", "2026-01-01", "2026-03-01"]
const INSTANTS = ["2026-01-01T00:00:00Z", "2026-01-01T05:30:00+05:30", "2026-01-01T00:00:00.001Z"]
const TENANTS = ["t1", "t2"]

const maybe = <T>(rng: Rng, values: readonly T[]): T | null => (rng.bool(0.15) ? null : rng.pick(values))
const makeRow = (rng: Rng, id: string): Row => ({
  id, tenantId: rng.pick(TENANTS), ownerId: maybe(rng, IDS), branch: maybe(rng, IDS), title: maybe(rng, TEXT), amount: maybe(rng, NUMBERS),
  qty: maybe(rng, INTEGERS), flag: maybe(rng, [true, false]), due: maybe(rng, DATES), at: rng.bool(0.15) ? null : new Date(rng.pick(INSTANTS)), ref: maybe(rng, UUIDS),
})

const ATTRS = ["user.id", "user.roleId", "user.branchId", "user.departmentId", "user.tenantId"]

function clause(rng: Rng): Record<string, unknown> {
  const field = rng.pick(Object.keys(catalog.fields))
  const operator = rng.pick(catalog.fields[field]!.operators)
  if (["isNull", "isNotNull", "isTrue", "isFalse"].includes(operator)) return { field, operator }
  const type = catalog.fields[field]!.type
  const literal = (): unknown => field === "ref" ? rng.pick(UUIDS) : type === "identifier" ? rng.pick(IDS) : type === "string" ? rng.pick(TEXT)
    : field === "qty" ? rng.pick(INTEGERS) : type === "number" ? rng.pick(NUMBERS) : type === "boolean" ? rng.bool() : type === "date" ? rng.pick(DATES) : rng.pick(INSTANTS)
  const attributable = (type === "identifier" || type === "string") && (operator === "equals" || operator === "notEquals" || operator === "in")
  if (operator === "in") return { field, operator, values: Array.from({ length: 1 + rng.int(3) }, () => (attributable && rng.bool(0.4) ? rng.pick(ATTRS) : literal())) }
  if (operator === "between") { const [from, to] = [literal() as number, literal() as number].sort((a, b) => a - b); return { field, operator, value: { from, to } } }
  if (attributable && rng.bool(0.5)) return { field, operator, userAttr: rng.pick(ATTRS) }
  return { field, operator, value: literal() }
}

function group(rng: Rng, depth: number): Record<string, unknown> {
  return { logic: rng.bool(0.6) ? "AND" : "OR", conditions: Array.from({ length: rng.bool(0.15) ? 0 : 1 + rng.int(2) }, () => (depth < 1 && rng.bool(0.2) ? group(rng, depth + 1) : clause(rng))) }
}

function makePolicy(rng: Rng, index: number): AbacPolicy {
  const scopeType = rng.pick(["tenant_default", "tenant_default", "role", "user"] as const)
  return {
    source: { policyId: `p${index}`, scopeType, ...(scopeType === "role" ? { scopeRefId: rng.pick(["r1", "r2"]) } : scopeType === "user" ? { scopeRefId: rng.pick(IDS) } : {}) },
    moduleKey: catalog.moduleKey, effect: rng.bool(0.75) ? "allow" : "deny", priority: rng.int(3),
    payload: {
      actions: ["read", "create", "update", "delete"].filter(() => rng.bool(0.6)), capabilities: [],
      conditions: { version: 2, systemScope: group(rng, 0), userFilters: rng.bool(0.7) ? { logic: "AND", conditions: [] } : group(rng, 1) },
      fieldAccess: { version: 1, read: [], write: [] },
    } as never,
  }
}

/** Policies the application itself accepts (a refused one never reaches either side). */
const usable = (policy: AbacPolicy): boolean => normalizeAbacPolicy({ policy, catalog, context: { userId: "u", roleId: "r", branchId: "b", departmentId: "d", tenantId: "t" } }).success

const applies = (policy: AbacPolicy, context: AbacContext): boolean =>
  policy.source.scopeType === "tenant_default" || (policy.source.scopeType === "role" ? policy.source.scopeRefId === context.roleId : policy.source.scopeRefId === context.userId)

const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const owner = new pg.Pool({ connectionString: roleUrl(OWNER_ROLE), max: 1 })
const app = new pg.Pool({ connectionString: roleUrl(APP_ROLE), max: 1 })
const appDb = drizzle(app)
const adminDb = drizzle(admin)
const rowSecurity = definePgRowSecurity({
  appRole: APP_ROLE, maintenanceRole: MAINTENANCE_ROLE, signingKey: SIGNING_KEY,
  tables: [{ entity: { name: "doc", tenantField: "tenantId", fields: Object.fromEntries(Object.keys(columnMap).map((name) => [name, {}])) }, table: docs, columnMap, catalog, actions: { select: "read", insert: "create", update: "update", delete: "delete" } }],
  onStale: (stale) => { throw new Error(`stale: ${stale.keys.join(",")}`) },
})

beforeAll(async () => {
  await ensureRoles(admin)
  await resetSchema(admin, SCHEMA)
  await owner.query(`CREATE TABLE ${SCHEMA}.docs (id text PRIMARY KEY, tenant_id text NOT NULL, owner_id text, branch text, title text COLLATE "und-x-icu", amount double precision, qty integer, flag boolean, due date, at timestamptz(3), ref uuid)`)
})
afterAll(async () => { await Promise.all([admin.end(), owner.end(), app.end()]) })

const scopeOf = (bundle: VerifiedAbacPolicyBundle, action: string, tenant: string): PredicateNode => Predicate.and(Predicate.eq("tenantId", tenant), buildActionScope({ bundle, action }).filter)

async function idsInScope(filter: PredicateNode): Promise<Set<string>> {
  return new Set((await adminDb.select({ id: docs.id }).from(docs).where(compileDrizzlePredicate(filter, columnMap))).map((row) => row.id))
}

const columns = (row: Row): SQL[] => [row.id, row.tenantId, row.ownerId, row.branch, row.title, row.amount, row.qty, row.flag, row.due, row.at?.toISOString() ?? null, row.ref].map((value) => sql`${value}`)

/** Runs one statement as the application role with the caller's context, then rolls back. */
async function asCaller(bundle: VerifiedAbacPolicyBundle, tenant: string, statement: SQL): Promise<number | "refused"> {
  const rollback = new Error("rollback")
  let count = 0
  try {
    await rowSecurity.transaction(appDb, { scope: { kind: "tenant", tenantId: tenant }, bundles: [bundle] }, async (tx) => {
      const result = await tx.execute(statement) as unknown as { rowCount: number }
      count = result.rowCount
      throw rollback
    })
  } catch (error) {
    if (error === rollback) return count
    const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code
    if (code === "42501") return "refused"
    throw error
  }
  throw new Error("unreachable")
}

const allows = (run: () => void): boolean => {
  try { run(); return true } catch (error) { if ((error as { code?: string }).code === "FORBIDDEN") return false; throw error }
}

describe("row security differential (PostgreSQL)", () => {
  it("selects the rows the repository selects and accepts the writes the application accepts", async () => {
    const seed = Number(process.env.DIFFERENTIAL_SEED ?? hashSeed("pg-row-security"))
    const runs = scaledRuns(30)
    const tally = { selects: 0, visible: 0, updates: 0, updatesAllowed: 0, inserts: 0, insertsAllowed: 0, deletes: 0 }
    for (let run = 0; run < runs; run++) {
      const rng = createRng(seed + run)
      const policies = Array.from({ length: 1 + rng.int(6) }, (_, index) => makePolicy(rng, index)).filter(usable)
      // Always one broad allow at the lowest tier, so that many cases have visible rows to write.
      if (rng.bool(0.5)) policies.push({ source: { policyId: "base", scopeType: "tenant_default" }, moduleKey: catalog.moduleKey, effect: "allow", priority: -1, payload: { actions: ["read", "create", "update", "delete"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { version: 1, read: [], write: [] } } as never })
      const rows = Array.from({ length: 30 }, (_, index) => makeRow(rng, `d${index}`))
      await admin.query(`TRUNCATE ${SCHEMA}.docs`)
      await adminDb.insert(docs).values(rows)
      await owner.query(rowSecurity.generate(policies).sql)
      await rowSecurity.installSigningKey(owner)
      for (let caller = 0; caller < 3; caller++) {
        const tenant = rng.pick(TENANTS)
        const context: AbacContext = { userId: rng.pick(IDS), roleId: maybe(rng, ["r1", "r2"]), branchId: maybe(rng, IDS), departmentId: maybe(rng, IDS), tenantId: tenant }
        const bundle = await createAbacBundle({ provider: { resolve: async () => policies.filter((policy) => applies(policy, context)) }, mode: "tenant", moduleKey: catalog.moduleKey, context, catalog })
        const where = `seed=${seed} run=${run} caller=${JSON.stringify(context)} policies=${JSON.stringify(policies.filter((policy) => applies(policy, context)))}`

        const readable = scopeOf(bundle, "read", tenant)
        const expected = await idsInScope(readable)
        const actual = await rowSecurity.transaction(appDb, { scope: { kind: "tenant", tenantId: tenant }, bundles: [bundle] }, async (tx) =>
          ((await tx.execute(sql`SELECT id FROM ${docs}`)) as unknown as { rows: { id: string }[] }).rows.map((row) => row.id))
        expect(actual.sort(), where).toEqual([...expected].sort())
        tally.selects++
        tally.visible += actual.length

        const canRead = (row: Row): boolean => evaluatePredicateTruth(row as never, readable) === true
        const updatable = await idsInScope(scopeOf(bundle, "update", tenant))
        const deletable = await idsInScope(scopeOf(bundle, "delete", tenant))
        const stored = await adminDb.select().from(docs) as Row[]
        for (const pre of rng.shuffle(stored).slice(0, 8)) {
          const change = makeRow(rng, pre.id)
          const keys = rng.shuffle(["ownerId", "branch", "title", "amount", "qty", "flag", "due", "at", "ref", "tenantId"] as const).slice(0, 1 + rng.int(2))
          const post = { ...pre, ...Object.fromEntries(keys.map((key) => [key, change[key]])) } as Row
          const reachable = updatable.has(pre.id) && expected.has(pre.id)
          // The application never changes the tenant; the database must refuse it too.
          const accepted = reachable && post.tenantId === tenant && canRead(post)
            && allows(() => enforceAbacWrite({ bundle, action: "update", record: post, existing: pre, changedFields: [...keys] }))
          const set = sql.join(keys.map((key) => sql`${sql.identifier(columnMap[key].name)} = ${key === "at" ? post.at?.toISOString() ?? null : post[key]}`), sql`, `)
          expect(await asCaller(bundle, tenant, sql`UPDATE ${docs} SET ${set} WHERE ${docs.id} = ${pre.id}`), `update ${JSON.stringify({ pre, post })} ${where}`).toBe(!reachable ? 0 : accepted ? 1 : "refused")
          tally.updates++
          tally.updatesAllowed += accepted ? 1 : 0

          expect(await asCaller(bundle, tenant, sql`DELETE FROM ${docs} WHERE ${docs.id} = ${pre.id}`), `delete ${JSON.stringify(pre)} ${where}`).toBe(deletable.has(pre.id) && expected.has(pre.id) ? 1 : 0)
          tally.deletes++

          const created = makeRow(rng, `n-${pre.id}`)
          if (rng.bool(0.8)) created.tenantId = tenant
          // RETURNING, as the repository inserts: the new row must also be readable.
          const insertable = created.tenantId === tenant && canRead(created) && allows(() => enforceAbacWrite({ bundle, action: "create", record: created }))
          expect(await asCaller(bundle, tenant, sql`INSERT INTO ${docs} VALUES (${sql.join(columns(created), sql`, `)}) RETURNING id`), `insert ${JSON.stringify(created)} ${where}`).toBe(insertable ? 1 : "refused")
          tally.inserts++
          tally.insertsAllowed += insertable ? 1 : 0
        }
      }
    }
    process.stdout.write(`row security differential: ${JSON.stringify(tally)}\n`)
    // A differential that only ever saw empty results would prove nothing.
    expect(tally.visible).toBeGreaterThan(100)
    expect(tally.updatesAllowed).toBeGreaterThan(10)
    expect(tally.insertsAllowed).toBeGreaterThan(10)
  }, 600_000)
})
