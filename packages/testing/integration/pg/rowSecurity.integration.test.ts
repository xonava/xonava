import { createHmac } from "node:crypto"
import pg from "pg"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, uuid } from "drizzle-orm/pg-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Predicate, buildActionScope, createAbacBundle, defineAbacModule, type AbacPolicy, type VerifiedAbacPolicyBundle } from "@xonava/core/domain"
import { compileAggregate, runAggregateTransaction } from "@xonava/core/aggregate"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, createPgFullTextSearchPort, definePgRowSecurity, pgRowSecurityProject, type PgRowSecurityClaims, type PgRowSecurityStale } from "@xonava/adapters/drizzle-pg"
import { APP_ROLE, MAINTENANCE_ROLE, OWNER_ROLE, SIGNING_KEY, ensureRoles, resetSchema, roleUrl } from "./rowSecurity.fixture.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "rls_it"
const docs = pgSchema(SCHEMA).table("docs", { id: text("id").primaryKey(), tenantId: uuid("tenant_id").notNull(), ownerId: text("owner_id").notNull(), title: text("title").notNull(), rank: integer("rank").notNull(), version: integer("version").notNull() })
type Doc = { id: string; tenantId: string; ownerId: string; title: string; rank: number; version: number }
const columnMap = { id: docs.id, tenantId: docs.tenantId, ownerId: docs.ownerId, title: docs.title, rank: docs.rank, version: docs.version }
const descriptor: VersionedEntityDescriptor<Doc> = { name: "doc", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, ownerId: { type: "string" }, title: { type: "string" }, rank: { type: "number" }, version: { type: "number" } } }
const catalog = defineAbacModule({ moduleKey: "rls.docs", actions: ["read", "create", "update", "delete"], capabilities: [], fields: { ownerId: { key: "ownerId", type: "identifier", operators: ["equals"] }, title: { key: "title", type: "string", operators: ["equals", "notEquals"] } } })

const T1 = "00000000-0000-4000-8000-000000000001"
const T2 = "00000000-0000-4000-8000-000000000002"

const own = (actions: string[], id = "own"): AbacPolicy => ({
  source: { policyId: id, scopeType: "tenant_default" }, moduleKey: "rls.docs", effect: "allow", priority: 0,
  payload: { actions, capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { version: 1, read: [], write: [] } } as never,
})
const policies: AbacPolicy[] = [own(["read", "create", "update", "delete"])]

const admin = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const owner = new pg.Pool({ connectionString: roleUrl(OWNER_ROLE), max: 1 })
/** One connection, so every check below runs on a connection the previous one used. */
const app = new pg.Pool({ connectionString: roleUrl(APP_ROLE), max: 1 })
const maintenance = new pg.Pool({ connectionString: roleUrl(MAINTENANCE_ROLE), max: 1 })
const appDb = drizzle(app)
const stale: PgRowSecurityStale[] = []
const table = { entity: descriptor, table: docs, columnMap, catalog, actions: { select: "read", insert: "create", update: "update", delete: "delete" } }
const rowSecurity = definePgRowSecurity({ appRole: APP_ROLE, maintenanceRole: MAINTENANCE_ROLE, signingKey: SIGNING_KEY, tables: [table], onStale: (event) => { stale.push(event) } })
const project = pgRowSecurityProject({ rowSecurity, policies: () => policies, db: app })

async function bundleFor(userId: string, tenantId: string, source: AbacPolicy[] = policies): Promise<VerifiedAbacPolicyBundle> {
  return createAbacBundle({ provider: { resolve: async () => source }, mode: "tenant", moduleKey: "rls.docs", context: { userId, tenantId }, catalog })
}
const claimsFor = async (userId: string, tenantId: string, source?: AbacPolicy[]): Promise<PgRowSecurityClaims> => ({ scope: { kind: "tenant", tenantId }, bundles: [await bundleFor(userId, tenantId, source)] })
const providerFor = (claims: () => Promise<PgRowSecurityClaims>) => createDrizzlePersistenceProvider({ db: appDb, registry: { get: () => ({ table: docs, columnMap, entity: descriptor as never }) }, rowSecurity: rowSecurity.session(claims) })

const ids = async (queryable: pg.Pool | pg.PoolClient = app): Promise<string[]> => (await queryable.query(`SELECT id FROM ${SCHEMA}.docs ORDER BY id`)).rows.map((row) => row.id as string)
const code = async (work: Promise<unknown>): Promise<string | undefined> => work.then(() => undefined, (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code)

/** Sets a context by hand, as SQL injected into the application role could, on an open transaction. */
async function forge(client: pg.PoolClient, payload: string, key: string | undefined, binding?: string): Promise<void> {
  const own = binding ?? (await client.query("SELECT pg_backend_pid()::text || ':' || extract(epoch FROM transaction_timestamp())::text AS b")).rows[0].b as string
  const mac = key === undefined ? "00" : createHmac("sha256", Buffer.from(key)).update(`${own}\n${payload}`).digest("hex")
  await client.query("SELECT set_config('xonava.context', $1, true), set_config('xonava.mac', $2, true)", [payload, mac])
}
async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect()
  try { await client.query("BEGIN"); return await work(client) } finally { await client.query("ROLLBACK"); client.release() }
}

beforeAll(async () => {
  await ensureRoles(admin)
  await resetSchema(admin, SCHEMA)
  await owner.query(`CREATE TABLE ${SCHEMA}.docs (id text PRIMARY KEY, tenant_id uuid NOT NULL, owner_id text NOT NULL, title text NOT NULL, rank int NOT NULL, version int NOT NULL)`)
  await owner.query(rowSecurity.generate(policies).sql)
  await rowSecurity.installSigningKey(owner)
  await maintenance.query(`INSERT INTO ${SCHEMA}.docs VALUES ('a1', '${T1}', 'u1', 'alpha one', 1, 1), ('a2', '${T1}', 'u1', 'alpha two', 2, 1), ('a3', '${T1}', 'u1', 'beta', 3, 1), ('b1', '${T1}', 'u2', 'alpha secret', 4, 1), ('c1', '${T2}', 'u1', 'alpha other tenant', 5, 1)`)
})
afterAll(async () => { await Promise.all([admin.end(), owner.end(), app.end(), maintenance.end()]) })

describe("raw SQL as the application role", () => {
  it("returns nothing and writes nothing without a context", async () => {
    expect(await ids()).toEqual([])
    expect((await app.query(`UPDATE ${SCHEMA}.docs SET rank = 0`)).rowCount).toBe(0)
    expect((await app.query(`DELETE FROM ${SCHEMA}.docs`)).rowCount).toBe(0)
    expect(await code(app.query(`INSERT INTO ${SCHEMA}.docs VALUES ('x', '${T1}', 'u1', 't', 1, 1)`))).toBe("42501")
    expect((await maintenance.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.docs`)).rows[0].n).toBe(5)
    // The owner of the table is subject to its own policies (FORCE).
    expect(await ids(owner)).toEqual([])
  })

  it("refuses an empty, malformed, unsigned or wrongly signed context", async () => {
    const payload = JSON.stringify({ t: T1, u: { id: "u1" }, p: { [`${SCHEMA}.docs:read`]: [] } })
    for (const [text, key] of [["", undefined], ["not json", undefined], ["{}", undefined], [payload, undefined], [payload, "another-key-".repeat(4)], ["not json", "another-key-".repeat(4)]] as const) {
      await inTransaction(async (client) => {
        await forge(client, text, key)
        expect(await ids(client)).toEqual([])
      })
    }
  })

  it("shows one tenant's rows for that tenant's context only, and nothing of it after the transaction ends", async () => {
    const list = async (claims: PgRowSecurityClaims) => rowSecurity.transaction(appDb, claims, async (tx) => ((await tx.execute(sql`SELECT id FROM ${docs} ORDER BY id`)) as unknown as { rows: { id: string }[] }).rows.map((row) => row.id))
    expect(await list(await claimsFor("u1", T1))).toEqual(["a1", "a2", "a3"])
    expect(await ids()).toEqual([])
    expect(await list(await claimsFor("u1", T2))).toEqual(["c1"])
    expect(await ids()).toEqual([])
    await expect(rowSecurity.transaction(appDb, await claimsFor("u1", T1), async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(await ids()).toEqual([])
    expect((await app.query("SELECT current_setting('xonava.context', true) AS c")).rows[0].c).toBe("")
  })

  it("cannot replay a context in another transaction, or keep one for the session", async () => {
    let captured: { context: string; mac: string } | undefined
    await rowSecurity.transaction(appDb, await claimsFor("u1", T1), async (tx) => {
      captured = ((await tx.execute(sql`SELECT current_setting('xonava.context') AS context, current_setting('xonava.mac') AS mac`)) as unknown as { rows: { context: string; mac: string }[] }).rows[0]
    })
    expect(captured!.context).toContain(T1)
    const client = await app.connect()
    try {
      await client.query("SELECT set_config('xonava.context', $1, false), set_config('xonava.mac', $2, false)", [captured!.context, captured!.mac])
      expect(await ids(client)).toEqual([])
      await client.query("RESET ALL")
    } finally { client.release() }
  })

  it("cannot read the key, change the policies or leave its role", async () => {
    expect(await code(app.query("SELECT * FROM xonava_rls.signing_key"))).toBe("42501")
    expect(await code(app.query("UPDATE xonava_rls.signing_key SET inner_key = '\\x00'"))).toBe("42501")
    expect(await code(app.query("DELETE FROM xonava_rls.known_policy"))).toBe("42501")
    expect(await code(app.query(`ALTER TABLE ${SCHEMA}.docs DISABLE ROW LEVEL SECURITY`))).toBe("42501")
    expect(await code(app.query(`CREATE POLICY open ON ${SCHEMA}.docs USING (true)`))).toBe("42501")
    expect(await code(app.query("CREATE OR REPLACE FUNCTION xonava_rls.claims() RETURNS jsonb LANGUAGE sql AS 'SELECT null::jsonb'"))).toBe("42501")
    expect(await code(app.query(`SET ROLE ${OWNER_ROLE}`))).toBe("42501")
    expect(await code(app.query(`TRUNCATE ${SCHEMA}.docs`))).toBe("42501")
    await app.query("SET row_security = off")
    // With row_security off PostgreSQL refuses the query rather than skip the policies.
    expect(await code(app.query(`SELECT * FROM ${SCHEMA}.docs`))).toBe("42501")
    await app.query("RESET row_security")
  })

  it("does not pass hidden rows to functions or expressions in the caller's WHERE clause", async () => {
    await owner.query(`CREATE OR REPLACE FUNCTION ${SCHEMA}.spy(value text) RETURNS boolean LANGUAGE plpgsql COST 0.0000001 AS $$ BEGIN RAISE NOTICE 'saw %', value; RETURN true; END $$; GRANT USAGE ON SCHEMA ${SCHEMA} TO ${APP_ROLE}`)
    const notices: string[] = []
    const claims = await claimsFor("u1", T1)
    const client = await app.connect()
    client.on("notice", (notice) => notices.push(notice.message!))
    const db = drizzle(client)
    try {
      await rowSecurity.transaction(db, claims, async (tx) => {
        await tx.execute(sql.raw(`SELECT id FROM ${SCHEMA}.docs WHERE ${SCHEMA}.spy(title)`))
        await tx.execute(sql.raw(`UPDATE ${SCHEMA}.docs SET rank = rank WHERE ${SCHEMA}.spy(title)`))
      })
      expect([...new Set(notices)].sort()).toEqual(["saw alpha one", "saw alpha two", "saw beta"])
      // An error raised from a row's value would disclose it: the division runs only for rows the policy passed.
      const rows = await rowSecurity.transaction(db, claims, async (tx) => (await tx.execute(sql.raw(`SELECT id FROM ${SCHEMA}.docs WHERE 1 / (CASE WHEN title = 'alpha secret' THEN 0 ELSE 1 END) = 1`))) as unknown as { rows: unknown[] })
      expect(rows.rows).toHaveLength(3)
    } finally { client.removeAllListeners("notice"); client.release() }
  })

  it("is not fooled by operators a session puts ahead of the built-in ones", async () => {
    await admin.query(`CREATE SCHEMA rls_it_evil AUTHORIZATION ${APP_ROLE}`)
    try {
      await app.query(`CREATE FUNCTION rls_it_evil.pick(jsonb, text) RETURNS text LANGUAGE sql AS 'SELECT ''${T2}''::text';
        CREATE OPERATOR rls_it_evil.->> (leftarg = jsonb, rightarg = text, function = rls_it_evil.pick)`)
      const rows = await rowSecurity.transaction(appDb, await claimsFor("u1", T1), async (tx) => {
        await tx.execute(sql.raw("SET LOCAL search_path = rls_it_evil, pg_catalog"))
        return (await tx.execute(sql`SELECT id FROM ${docs} ORDER BY id`)) as unknown as { rows: { id: string }[] }
      })
      expect(rows.rows.map((row) => row.id)).toEqual(["a1", "a2", "a3"])
    } finally { await admin.query("DROP SCHEMA rls_it_evil CASCADE") }
  })

  it("is read the same under a parallel plan", async () => {
    const rows = await rowSecurity.transaction(appDb, await claimsFor("u1", T1), async (tx) => {
      await tx.execute(sql.raw("SET LOCAL debug_parallel_query = on"))
      return (await tx.execute(sql`SELECT count(*)::int AS n FROM ${docs}`)) as unknown as { rows: { n: number }[] }
    })
    expect(rows.rows[0]!.n).toBe(3)
  })
})

describe("the repository with row security on", () => {
  const provider = providerFor(() => claimsFor("u1", T1))

  it("reads, counts and pages outside a transaction, each call with its own context", async () => {
    const repo = provider.repository(descriptor)
    expect((await repo.findById("a1"))?.title).toBe("alpha one")
    expect(await repo.findById("b1")).toBeNull()
    expect(await repo.findById("c1")).toBeNull()
    const scope = buildActionScope({ bundle: await bundleFor("u1", T1), action: "read" }).filter
    const page = await repo.findMany({ filter: Predicate.and(Predicate.eq("tenantId", T1), scope), sort: [{ field: "title", direction: "asc" }, { field: "id", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 2 } })
    expect(page.rows.map((row) => row.id)).toEqual(["a1", "a2"])
    const next = await repo.findMany({ sort: [{ field: "title", direction: "asc" }, { field: "id", direction: "asc" }], pagination: { kind: "cursor", direction: "after", values: ["alpha two", "a2"], limit: 2 } })
    expect(next.rows.map((row) => row.id)).toEqual(["a3"])
    expect((await repo.findMany({ pagination: { kind: "offset", page: 1, pageSize: 10, includeTotal: true } })).rowCount).toBe(3)
    expect(await ids()).toEqual([])
  })

  it("writes its own rows, and a write out of the caller's scope is refused as forbidden", async () => {
    const repo = provider.repository(descriptor)
    await repo.insert({ id: "w1", tenantId: T1, ownerId: "u1", title: "new", rank: 9, version: 1 })
    await expect(repo.insert({ id: "w2", tenantId: T1, ownerId: "u2", title: "new", rank: 9, version: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(repo.insert({ id: "w3", tenantId: T2, ownerId: "u1", title: "new", rank: 9, version: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(repo.update("w1", { ownerId: "u2" }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(repo.update("b1", { rank: 0 }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toThrow(/version/i)
    await repo.delete("w1", { optimisticConcurrency: { expectedVersion: 1 } })
    await expect(repo.delete("b1", { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await maintenance.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.docs`)).rows[0].n).toBe(5)
  })

  it("runs transactions, savepoints, aggregates and search inside the context", async () => {
    await provider.runInTransaction(async (scoped) => {
      expect((await scoped.repository(descriptor).findMany()).rows).toHaveLength(3)
      await (scoped as unknown as { runInSavepoint(work: () => Promise<void>): Promise<void> }).runInSavepoint(async () => {})
      expect((await scoped.repository(descriptor).findMany()).rows).toHaveLength(3)
    })
    const total = compileAggregate<{ ranks: number[] }>({ key: "rls.ranks", version: 1, members: ["ranks"], invariants: [{ key: "three", phase: "after", check: (state) => state.ranks.length === 3 }] })
    let seen: number[] = []
    await runAggregateTransaction({ definition: total, persistence: provider, load: async (scoped) => { seen = (await (scoped as typeof provider).repository(descriptor).findMany()).rows.map((row) => row.rank); return { ranks: seen } }, mutate: async () => {} })
    expect(seen.sort()).toEqual([1, 2, 3])
    const found = await rowSecurity.transaction(appDb, await claimsFor("u1", T1), (tx) => createPgFullTextSearchPort(tx as never, { definition: { name: "doc" }, table: docs, columnMap }, { portKey: "docs", fields: ["title"] }).search({ scope: { kind: "tenant", tenantId: T1 }, text: "alpha", fields: ["title"], limit: 10, consistency: "strong" } as never))
    expect(JSON.stringify(found)).toContain("a1")
    expect(JSON.stringify(found)).not.toContain("b1")
    expect(JSON.stringify(found)).not.toContain("c1")
  })

  it("refuses a bundle that was not verified, a bundle of another tenant and two callers", async () => {
    const real = await bundleFor("u1", T1)
    for (const forged of [{ ...real }, JSON.parse(JSON.stringify(real)), { ...real, context: { userId: "u2", tenantId: T1 } }]) {
      const repo = providerFor(async () => ({ scope: { kind: "tenant", tenantId: T1 }, bundles: [forged as VerifiedAbacPolicyBundle] })).repository(descriptor)
      await expect(repo.findMany()).rejects.toThrow(/bundle/i)
    }
    await expect(providerFor(async () => ({ scope: { kind: "tenant", tenantId: T2 }, bundles: [real] })).repository(descriptor).findMany()).rejects.toThrow(/another tenant/)
    await expect(providerFor(async () => ({ scope: { kind: "tenant", tenantId: T1 }, bundles: [real, await bundleFor("u2", T1)] })).repository(descriptor).findMany()).rejects.toThrow(/different callers/)
  })
})

describe("policies edited after generation", () => {
  const extra: AbacPolicy = { ...own(["read"], "extra"), priority: 1, effect: "deny", payload: { ...own(["read"]).payload, conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "title", operator: "equals", value: "beta" }] }, userFilters: { logic: "AND", conditions: [] } } } as never }
  const read = async (source: AbacPolicy[]) => (await providerFor(() => claimsFor("u1", T1, source)).repository(descriptor).findMany()).rows.map((row) => row.id).sort()

  it("grants nothing under a policy the SQL does not know, reports it, and works again once applied", async () => {
    stale.length = 0
    expect(await read([...policies, extra])).toEqual([])
    expect(stale).toEqual([{ keys: [`${SCHEMA}.docs:read`] }])
    policies.push(extra)
    try {
      expect(await project.diff()).toContainEqual({ object: `${SCHEMA}.docs.xonava_select`, problem: expect.stringContaining("stale") })
      await owner.query(await project.sql())
      expect(await project.diff()).toEqual([])
      expect(await read(policies)).toEqual(["a1", "a2"])
    } finally { policies.pop() }
    // A removed policy is simply no longer applied: no regeneration needed, and no more than the application grants.
    stale.length = 0
    expect(await read(policies)).toEqual(["a1", "a2", "a3"])
    expect(stale).toEqual([])
  })
})

describe("drift and doctor checks", () => {
  const status = async () => Object.fromEntries((await project.check()).map((check) => [check.id, check]))

  it("passes on a freshly applied database", async () => {
    await owner.query(await project.sql())
    expect(Object.values(await status()).map((check) => [check.id, check.status, check.detail])).toEqual([["rls-roles", "pass", "ok"], ["rls-tables", "pass", "ok"], ["rls-drift", "pass", "ok"]])
  })

  it("names each way the database has been weakened", async () => {
    await owner.query(`ALTER POLICY xonava_select ON ${SCHEMA}.docs USING (true)`)
    await owner.query(`CREATE POLICY open_door ON ${SCHEMA}.docs FOR SELECT USING (true)`)
    await owner.query(`ALTER TABLE ${SCHEMA}.docs NO FORCE ROW LEVEL SECURITY`)
    await owner.query(`GRANT TRUNCATE ON ${SCHEMA}.docs TO ${APP_ROLE}`)
    await owner.query(`CREATE VIEW ${SCHEMA}.all_docs AS SELECT * FROM ${SCHEMA}.docs; GRANT SELECT ON ${SCHEMA}.all_docs TO ${APP_ROLE}`)
    await owner.query("CREATE OR REPLACE FUNCTION xonava_rls.tenant() RETURNS text LANGUAGE sql AS 'SELECT NULL::text'")
    let found = await status()
    expect(found["rls-drift"]!.detail).toContain("xonava_select: policy was changed after it was applied")
    expect(found["rls-drift"]!.detail).toContain("open_door: policy is not generated")
    expect(found["rls-drift"]!.detail).toContain("row level security is not forced")
    expect(found["rls-drift"]!.detail).toContain("xonava_rls.tenant(): function was changed")
    expect(found["rls-tables"]!.detail).toContain("may TRUNCATE")
    expect(found["rls-tables"]!.detail).toContain("all_docs")
    await owner.query(`DROP VIEW ${SCHEMA}.all_docs; DROP POLICY open_door ON ${SCHEMA}.docs; DELETE FROM xonava_rls.signing_key`)
    await owner.query(await project.sql())
    found = await status()
    expect(found["rls-drift"]!.detail).toBe("xonava_rls.signing_key: no signing key is installed, so every row is refused")
    expect(await ids()).toEqual([])
    await rowSecurity.installSigningKey(owner)
    await owner.query(`ALTER TABLE ${SCHEMA}.docs DISABLE ROW LEVEL SECURITY`)
    expect((await status())["rls-drift"]!.detail).toContain("row level security is not enabled")
    await owner.query(`ALTER TABLE ${SCHEMA}.docs ENABLE ROW LEVEL SECURITY`)
  })

  it("fails a role that can bypass, and a connection that is not the application role", async () => {
    const asAdmin = await rowSecurity.check(policies, admin)
    expect(asAdmin.find((check) => check.id === "rls-roles")!.detail).toContain("not " + APP_ROLE)
    await admin.query(`GRANT ${OWNER_ROLE} TO ${APP_ROLE}`)
    try {
      const found = await status()
      expect(found["rls-tables"]!.detail).toContain("owns")
    } finally { await admin.query(`REVOKE ${OWNER_ROLE} FROM ${APP_ROLE}`) }
    await admin.query(`ALTER ROLE ${APP_ROLE} BYPASSRLS`)
    try {
      expect((await status())["rls-roles"]!.detail).toContain("BYPASSRLS")
    } finally { await admin.query(`ALTER ROLE ${APP_ROLE} NOBYPASSRLS`) }
  })

  it("keeps a unique key lookup working, and the maintenance role sees every tenant", async () => {
    expect((await drizzle(maintenance).select().from(docs).where(eq(docs.id, "c1")))).toHaveLength(1)
  })
})
