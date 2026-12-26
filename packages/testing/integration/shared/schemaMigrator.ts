import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import type { AdminSchemaPorts } from "@xonava/core/admin"
import { FRAMEWORK_DOMAIN_DEPENDENCIES, FRAMEWORK_DOMAINS, resolveFrameworkDomains, type FrameworkDomain } from "@xonava/adapters/migrate"
import type { SchemaCatalog } from "./schemaCatalog.js"

/** What a dialect gives the shared migrator scenarios: a database nobody has touched, and the few things only its SQL can do. */
export interface MigratorScenarioFixture {
  readonly dialect: "postgres" | "mysql" | "d1"
  /** A migrator over the database, with the domains it is configured with. */
  migrator(domains?: readonly FrameworkDomain[]): AdminSchemaPorts
  /** A migrator on connections of its own. */
  another(domains?: readonly FrameworkDomain[]): AdminSchemaPorts
  /** The ids the build ships for this dialect, in order. */
  readonly shipped: readonly string[]
  /** Runs statements outside the migrator (`framework_test.` stands for the schema under test). */
  run(sql: string): Promise<void>
  rows(sql: string): Promise<readonly Record<string, unknown>[]>
  record(id: string): Promise<void>
  /** The whole schema as the catalog describes it. */
  catalog(): Promise<SchemaCatalog>
  /** A second applier that holds the apply lock until released. */
  holdLock(): Promise<() => Promise<void>>
  /** A migrator over the same database whose connection fails on the statement of `id` that contains `fragment`, as a database error would. */
  failingAt(id: string, fragment?: string): AdminSchemaPorts
  /** Closes the connections and drops the database or schema. */
  dispose(): Promise<void>
}

const oldChain = (dialect: string, file: string): Promise<string> => readFile(fileURLToPath(new URL(`../../fixtures/${dialect}/old-chain/${file}`, import.meta.url)), "utf8")
/**
 * Tables the old chain created and no shipped store ever used. No domain creates them. A database of 0.14 keeps them, with their rows;
 * the framework neither manages nor reports them.
 */
const RETIRED = {
  postgres: ["audit", "cache_generations", "ev1_business_effects", "finalizers", "idempotency", "j1_jobs", "leases", "outbox", "records"],
  mysql: ["records"],
  d1: ["framework_audit", "framework_cache_generations", "framework_ev1_business_effects", "framework_finalizers", "framework_idempotency", "framework_j1_jobs", "framework_job_progress", "framework_leases", "framework_outbox", "framework_records", "framework_workflow_signals_before_0008"],
} as const
const RETIRED_KIND = { postgres: "r", mysql: "BASE TABLE", d1: "table" } as const
/** The catalog entries of the retired tables. PostgreSQL and MySQL list an index with its table; SQLite lists it on its own. */
const retiredEntries = (dialect: keyof typeof RETIRED): string[] =>
  [...RETIRED[dialect].map((name) => `${RETIRED_KIND[dialect]} ${name}`), ...(dialect === "d1" ? ["index framework_records_tenant_idx"] : [])].sort()
const QUOTA_RECORD = { postgres: "0025_quotas", mysql: "0027_quotas", d1: "0026_quotas" } as const
const QUOTA_MIGRATION = "quotas/0001_baseline"

/**
 * The scenarios every dialect must pass: all domains together are exactly the schema of the old chain; one domain brings only what it
 * needs and the rest can follow; a database of 0.14 is adopted and any other old one refused; only one apply runs at a time; a run that
 * dies continues; anything the records do not explain is refused before a statement runs.
 */
export function defineSchemaMigratorScenarios(open: () => Promise<MigratorScenarioFixture>): void {
  const scenario = (name: string, body: (fixture: MigratorScenarioFixture) => Promise<void>) => it(name, async () => {
    const fixture = await open()
    try { await body(fixture) } finally { await fixture.dispose() }
  })
  const pg = (f: MigratorScenarioFixture) => (f.dialect === "postgres" ? "framework_test." : "")
  const table = (f: MigratorScenarioFixture, name: string) => `${pg(f)}${f.dialect === "d1" ? "framework_" : ""}${name}`
  const recorded = async (f: MigratorScenarioFixture) => (await f.rows(`SELECT migration_id FROM ${pg(f)}xonava_schema_version`)).map((row) => String(row.migration_id)).sort()
  const oldCatalog = async (f: MigratorScenarioFixture) => JSON.parse(await oldChain(f.dialect, "catalog.json")) as SchemaCatalog
  /** What every domain together must create: the old chain's schema without the retired tables. */
  const expectedCatalog = async (f: MigratorScenarioFixture): Promise<SchemaCatalog> => Object.fromEntries(Object.entries(await oldCatalog(f)).filter(([name]) => !retiredEntries(f.dialect).includes(name)))
  const idsOf = (f: MigratorScenarioFixture, domains: readonly string[]) => f.shipped.filter((id) => domains.includes(id.split("/")[0]!))
  /** Rows of 0.14 in the tables an application cannot lose, each with the columns that have no default. */
  const oldRows = (f: MigratorScenarioFixture): readonly (readonly [table: string, columns: string, values: string])[] => {
    const d1 = f.dialect === "d1"
    const at = d1 ? "1700000000000" : "'2026-01-02 03:04:05'"
    const mysql = f.dialect === "mysql"
    return [
      [table(f, "sequences"), "scope_id, name, period, value", "'t1', 'invoice', '2026', 41"],
      [`${pg(f)}jobs`, `id, job_type, job_version, scope, tenant_id, payload, status, run_at, idempotency_scope, ${mysql ? "`idempotency_key`" : "idempotency_key"}, fingerprint${d1 ? ", created_at" : ""}`, `'job-1', 'mail', 1, 'tenant', 't1', '{"to":1}', 'queued', ${at}, 's1', 'k1', 'f1'${d1 ? `, ${at}` : ""}`],
      [`${pg(f)}${mysql ? "idempotency" : "idempotency_receipts"}`, `id, scope, ${mysql ? "`key`" : "key"}, fingerprint, token, status${d1 ? ", created_at" : ""}`, `'r1', 's1', 'k1', 'f1', 'token-1', 'completed'${d1 ? `, ${at}` : ""}`],
      [table(f, "governance_holds"), `id, tenant_id, scope_id, kind, reason, placed_by, ${d1 ? "placed_at_ms" : "placed_at"}`, `'hold-1', 't1', 's1', 'tenant', 'case 7', 'u1', ${at}`],
      [`${pg(f)}${mysql ? "audit" : "audit_records"}`, "id, created_at, action, resource_type, resource_id, actor_id, actor_type", `'a1', ${at}, 'order.create', 'order', 'o1', 'u1', 'user'`],
      // Retired tables: nothing manages them, and their rows stay as well.
      [table(f, "records"), `id, tenant_id, value${mysql ? ", name" : ""}`, `'old-1', 't1', '{"n":1}'${mysql ? ", 'kept'" : ""}`],
      ...(mysql ? [] : [[table(f, "leases"), `lease_key, owner, fence, expires_at_ms`, "'l1', 'w1', 3, 5"]] as const),
      // D1 keeps the chain in the audit records alone.
      ...(d1 ? [] : [[`${pg(f)}audit_chain_heads`, "scope, seq, mac", "'t1', 9, 'mac-9'"]] as const),
    ]
  }
  const dataOf = async (f: MigratorScenarioFixture) => Object.fromEntries(await Promise.all(oldRows(f).map(async ([name]) => [name, await f.rows(`SELECT * FROM ${name}`)] as const)))
  /** The database the old chain leaves: with the quota tables of the first 0.15 builds, or without, as 0.14 did. */
  const loadOldChain = async (f: MigratorScenarioFixture, quotas: boolean) => {
    await f.run(await oldChain(f.dialect, "schema.sql"))
    if (!quotas) await f.run(`DROP TABLE ${table(f, "quota_windows")};\nDROP TABLE ${table(f, "quota_receipts")};\nDELETE FROM ${pg(f)}xonava_schema_version WHERE migration_id = '${QUOTA_RECORD[f.dialect]}';`)
    for (const [name, columns, values] of oldRows(f)) await f.run(`INSERT INTO ${name} (${columns}) VALUES (${values});`)
  }

  scenario("all domains together leave exactly the schema the old migration chain left", async (f) => {
    const before = await f.migrator().status()
    expect(before).toMatchObject({ dialect: f.dialect, state: "uninitialised", canApply: true, unknown: [], pending: f.shipped })
    expect(before.domains).toEqual(FRAMEWORK_DOMAINS.map((name) => ({ name, selected: true, applied: false })))
    expect(await f.migrator().apply()).toEqual({ applied: true, state: "current", migrations: f.shipped, remaining: [] })
    const catalog = await f.catalog()
    expect(catalog).toEqual(await expectedCatalog(f))
    // Nothing else is missing: what the old chain had and the domains do not create is the list above, word for word.
    expect(Object.keys(await oldCatalog(f)).filter((name) => !(name in catalog)).sort()).toEqual(retiredEntries(f.dialect))
    const after = await f.migrator().status()
    expect(after).toMatchObject({ state: "current", pending: [], columns: { ok: true } })
    expect(after.domains.every((domain) => domain.applied && domain.selected)).toBe(true)
    expect(await recorded(f)).toEqual([...FRAMEWORK_DOMAINS, ...f.shipped].sort())
    expect(await f.migrator().apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
  })

  for (const domain of FRAMEWORK_DOMAINS) {
    scenario(`${domain} applies alone with what it needs, creates only those tables, and the full set can follow`, async (f) => {
      const all = await expectedCatalog(f)
      const needed = resolveFrameworkDomains([domain])
      expect(await f.migrator([domain]).apply()).toEqual({ applied: true, state: "current", migrations: idsOf(f, needed), remaining: [] })
      const status = await f.migrator([domain]).status()
      expect(status).toMatchObject({ state: "current", columns: { ok: true } })
      expect(status.domains.filter((entry) => entry.applied).map((entry) => entry.name)).toEqual(needed)
      expect(FRAMEWORK_DOMAIN_DEPENDENCIES[domain].every((name) => needed.includes(name))).toBe(true)
      expect(await f.catalog()).not.toEqual(all)
      expect(await f.migrator().apply()).toMatchObject({ applied: true, migrations: f.shipped.filter((id) => !idsOf(f, needed).includes(id)) })
      expect(await f.catalog()).toEqual(all)
    })
  }

  scenario("a request names other domains than the configuration; unknown and empty selections are refused", async (f) => {
    expect(await f.migrator(["sequences"]).apply({ domains: ["cache"] })).toMatchObject({ applied: true, migrations: idsOf(f, ["base", "cache"]) })
    expect(await f.migrator(["sequences"]).status()).toMatchObject({ state: "pending", pending: idsOf(f, ["legal-holds", "sequences"]) })
    expect(await f.migrator(["cache"]).status()).toMatchObject({ state: "current" })
    await expect(f.migrator().apply({ domains: ["job"] })).rejects.toThrow(/Unknown framework domain "job".*jobs/)
    await expect(f.migrator().status({ domains: [] })).rejects.toThrow("non-empty list")
  })

  for (const quotas of [false, true]) {
    scenario(`a database at the end of ${quotas ? "the first 0.15 builds" : "0.14"} is adopted: its domains are recorded, its data stays`, async (f) => {
      await loadOldChain(f, quotas)
      const before = await f.migrator().status()
      expect(before).toMatchObject({ state: "adoptable", canApply: true, unknown: [], pending: quotas ? [] : [QUOTA_MIGRATION] })
      const legacy = await recorded(f)
      const data = await dataOf(f)
      expect(Object.values(data).map((rows) => rows.length)).toEqual(oldRows(f).map(() => 1))
      const result = await f.migrator().apply()
      expect(result).toMatchObject({ applied: true, state: "current", migrations: quotas ? [] : [QUOTA_MIGRATION], remaining: [], adopted: FRAMEWORK_DOMAINS.filter((domain) => quotas || domain !== "quotas") })
      expect(await f.catalog()).toEqual(await oldCatalog(f))
      expect(await dataOf(f)).toEqual(data)
      expect(await recorded(f)).toEqual([...legacy, ...FRAMEWORK_DOMAINS, ...f.shipped].sort())
      expect(await f.migrator().status()).toMatchObject({ state: "current", unknown: [], columns: { ok: true } })
      expect(await f.migrator().apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
    })
  }

  scenario("adopting for one domain records every domain the old database holds, and creates nothing", async (f) => {
    await loadOldChain(f, false)
    const catalog = await f.catalog()
    expect(await f.migrator(["jobs"]).apply()).toMatchObject({ applied: true, migrations: [], adopted: FRAMEWORK_DOMAINS.filter((domain) => domain !== "quotas") })
    expect(await f.catalog()).toEqual(catalog)
    expect(await f.migrator().status()).toMatchObject({ state: "pending", pending: [QUOTA_MIGRATION] })
  })

  scenario("the retired tables of an old database are neither reported nor needed: it works the same once they are dropped", async (f) => {
    await loadOldChain(f, false)
    const drop = [...RETIRED[f.dialect]].sort((a, b) => Number(b === "framework_job_progress") - Number(a === "framework_job_progress")).map((name) => `DROP TABLE ${pg(f)}${name};`).join("\n")
    const before = JSON.stringify({ ...(await f.migrator().status()), domains: [] })
    for (const name of RETIRED[f.dialect]) expect(before).not.toContain(`"${name}"`)
    await f.migrator().apply()
    await f.run(drop)
    expect(await f.migrator().status()).toMatchObject({ state: "current", unknown: [], columns: { ok: true } })
    expect(await f.catalog()).toEqual(await expectedCatalog(f))
  })

  scenario("tables under the retired names are the application's own: they hold up nothing", async (f) => {
    if (f.dialect === "postgres") await f.run("CREATE SCHEMA IF NOT EXISTS framework_test;")
    for (const name of RETIRED[f.dialect]) await f.run(`CREATE TABLE ${pg(f)}${name} (mine INTEGER);`)
    expect(await f.migrator().status()).toMatchObject({ state: "uninitialised", canApply: true })
    expect(await f.migrator().apply()).toMatchObject({ applied: true, state: "current", migrations: f.shipped })
  })

  const changes: readonly (readonly [string, (f: MigratorScenarioFixture) => string, RegExp])[] = [
    ["an older version", (f) => `DELETE FROM ${pg(f)}xonava_schema_version WHERE migration_id LIKE '%_notifications';`, /older framework schema.*0\.14 first/],
    ["a missing table", (f) => `DROP TABLE ${pg(f)}approval_decisions;`, /missing tables: approval_decisions/],
    ["a missing column", (f) => `ALTER TABLE ${pg(f)}api_keys DROP COLUMN last_four;`, /missing columns: api_keys\.last_four/],
    ["a missing index", (f) => (f.dialect === "mysql" ? "ALTER TABLE jobs DROP INDEX jobs_claim_idx;" : `DROP INDEX ${pg(f)}jobs_claim_idx;`), /missing indexes: jobs_claim_idx/],
  ]
  for (const [what, change, reason] of changes) {
    scenario(`an old database with ${what} is refused and left as it is`, async (f) => {
      await loadOldChain(f, false)
      await f.run(change(f))
      const [catalog, records] = [await f.catalog(), await recorded(f)]
      const status = await f.migrator().status()
      expect(status).toMatchObject({ state: "outdated", canApply: false })
      expect(status.reason).toMatch(reason)
      expect(await f.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_OUTDATED", migrations: [] })
      expect(await f.catalog()).toEqual(catalog)
      expect(await recorded(f)).toEqual(records)
    })
  }

  scenario("an apply is refused while another applier holds the lock, and changes nothing", async (f) => {
    const release = await f.holdLock()
    expect(await f.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: f.shipped })
    // Reading never needs the lock.
    expect((await f.migrator().status()).state).toBe("uninitialised")
    await release()
    expect(await f.migrator().apply()).toMatchObject({ applied: true, migrations: f.shipped })
  })

  scenario("two processes adding different domains at once: each is done or told to retry, nothing runs twice", async (f) => {
    await f.migrator(["cache"]).apply()
    const outcomes = await Promise.all([f.migrator(["jobs"]).apply(), f.another(["schedules", "audit"]).apply()])
    for (const outcome of outcomes) expect(outcome.applied || outcome.reason === "SCHEMA_LOCKED").toBe(true)
    expect(outcomes.some((outcome) => outcome.applied)).toBe(true)
    const done = outcomes.flatMap((outcome) => outcome.migrations)
    expect(new Set(done).size).toBe(done.length)
    await f.migrator(["jobs"]).apply()
    await f.another(["schedules", "audit"]).apply()
    expect((await f.migrator().status()).domains.filter((domain) => domain.applied).map((domain) => domain.name)).toEqual(["base", "legal-holds", "audit", "cache", "jobs", "schedules"])
  })

  scenario("a run that fails in the middle names the migration, keeps the earlier domains, and the next run completes it", async (f) => {
    const failing = "workflows/0001_baseline"
    const index = f.shipped.indexOf(failing)
    const result = await f.failingAt(failing, "workflow_signals").apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: failing }, migrations: f.shipped.slice(0, index), remaining: f.shipped.slice(index) })
    expect(await f.migrator().status()).toMatchObject({ state: "pending", canApply: true, pending: f.shipped.slice(index) })
    expect(await f.migrator().apply()).toMatchObject({ applied: true, migrations: f.shipped.slice(index) })
    expect(await f.catalog()).toEqual(await expectedCatalog(f))
  })

  scenario("a failure in the very first file leaves a database the next run completes", async (f) => {
    expect(await f.failingAt("base/0001_baseline").apply()).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", migrations: [] })
    expect(await f.migrator().apply()).toMatchObject({ applied: true, migrations: f.shipped })
  })

  scenario("a database that records a migration this build does not ship is refused as a downgrade", async (f) => {
    await f.migrator().apply()
    await f.record("jobs/9999_from_the_future")
    const status = await f.migrator().status()
    expect(status).toMatchObject({ state: "ahead", canApply: false, unknown: ["jobs/9999_from_the_future"], pending: [] })
    expect(status.reason).toContain("newer framework schema")
    expect(await f.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_AHEAD", migrations: [] })
  })

  scenario("records that contradict each other are refused", async (f) => {
    await f.migrator(["jobs"]).apply()
    await f.run(`DELETE FROM ${pg(f)}xonava_schema_version WHERE migration_id IN ('legal-holds', 'legal-holds/0001_baseline');`)
    expect(await f.migrator(["jobs"]).status()).toMatchObject({ state: "inconsistent", canApply: false, reason: expect.stringContaining("jobs is recorded without a domain it needs") })
    expect(await f.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_INCONSISTENT", migrations: [] })
  })

  scenario("a table of a selected domain that nobody recorded is never taken over", async (f) => {
    if (f.dialect === "postgres") await f.run("CREATE SCHEMA IF NOT EXISTS framework_test;")
    await f.run(`CREATE TABLE ${pg(f)}webhook_endpoints (mine INTEGER);`)
    const status = await f.migrator().status()
    expect(status).toMatchObject({ state: "unversioned", canApply: false })
    expect(status.reason).toContain("webhook_endpoints")
    expect(await f.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_UNVERSIONED", migrations: [] })
    // A domain that has nothing to do with that table is not held up by it.
    expect(await f.migrator(["jobs"]).apply()).toMatchObject({ applied: true })
    const conflict = await f.migrator(["webhooks"]).status()
    expect(conflict).toMatchObject({ state: "conflict", canApply: false })
    expect(conflict.reason).toContain("xonava migrate apply --domains webhooks --yes")
    expect(await f.migrator(["webhooks"]).apply()).toMatchObject({ applied: false, reason: "SCHEMA_TABLES_EXIST", migrations: [] })
  })

  scenario("a stopped run reports what is left and applies nothing", async (f) => {
    const controller = new AbortController()
    controller.abort()
    expect(await f.migrator().apply({}, { signal: controller.signal })).toMatchObject({ applied: false, reason: "ABORTED", migrations: [], remaining: f.shipped })
    expect((await f.migrator().status()).state).toBe("uninitialised")
  })
}
