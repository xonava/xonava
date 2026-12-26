import { ConfigurationError } from "@xonava/core/domain"
import { getTableConfig } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"
import * as schemaEntry from "../schema"
import { createPgFrameworkSchema, PG_FRAMEWORK_MIGRATIONS, PG_FRAMEWORK_TABLES } from "../schema"
import { assertPgFrameworkSchemaVersion, createPgFrameworkSchemaCheck, createPgSchemaGuard, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, type PgSchemaVersionClient } from "../frameworkSchemaVersion"
import { describePgTable } from "../../__tests__/support/describeDrizzleTable"
import { FRAMEWORK_DOMAINS } from "../../drizzle-shared/frameworkDomains"

const rejection = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

/** Answers the existence probe with `present` and the version read with `rows`, recording each query. */
function scripted(present: unknown, rows: unknown[] = []): PgSchemaVersionClient & { calls: { text: string; values?: unknown[] }[] } {
  const calls: { text: string; values?: unknown[] }[] = []
  return {
    calls,
    async query(text: string, values?: unknown[]) {
      calls.push(values === undefined ? { text } : { text, values })
      return text.startsWith("SELECT to_regclass") ? { rows: present === undefined ? [] : [{ present }] } : { rows }
    },
  }
}

describe("PostgreSQL framework schema", () => {
  it("declares every framework table as the reference migrations create it", () => {
    const schema = createPgFrameworkSchema()
    expect(Object.keys(schema)).toEqual(Object.keys(PG_FRAMEWORK_TABLES))
    expect(Object.fromEntries(Object.entries(schema).map(([key, table]) => [key, describePgTable(table)]))).toMatchSnapshot()
  })

  it("exports the default tables at the top level for drizzle-kit", () => {
    const schema = createPgFrameworkSchema()
    const exported = Object.entries(schemaEntry).filter(([name]) => name.startsWith("xonava"))
    expect(exported.map(([name]) => name)).toEqual(Object.keys(schema).map((key) => `xonava${key[0]!.toUpperCase()}${key.slice(1)}`))
    for (const [name, table] of exported) expect(describePgTable(table as never)).toEqual(describePgTable(schema[`${name[6]!.toLowerCase()}${name.slice(7)}` as keyof typeof schema]))
  })

  it("lists the reference migrations in order", () => {
    expect(PG_FRAMEWORK_MIGRATIONS).toEqual(FRAMEWORK_DOMAINS.map((domain) => `${domain}/0001_baseline`))
    expect(Object.isFrozen(PG_FRAMEWORK_MIGRATIONS)).toBe(true)
    expect(Object.isFrozen(PG_FRAMEWORK_TABLES)).toBe(true)
  })

  it("places the tables in the public schema unqualified, or in a named schema", () => {
    expect(getTableConfig(createPgFrameworkSchema().workflows).schema).toBeUndefined()
    expect(getTableConfig(createPgFrameworkSchema({ schema: "public" }).workflows).schema).toBeUndefined()
    const named = createPgFrameworkSchema({ schema: "framework_test" })
    for (const table of Object.values(named)) expect(getTableConfig(table).schema).toBe("framework_test")
  })

  it("renames tables and derives their index and constraint names from the new names", () => {
    const renamed = createPgFrameworkSchema({ tables: { workflowSignals: "alt_signals", temporalHeads: "alt_heads", leaseRecords: "alt_leases" } })
    expect(describePgTable(renamed.workflowSignals)).toEqual(expect.arrayContaining(["table alt_signals", "unique alt_signals_seq_uq (seq)", "index alt_signals_pending_idx (instance_id, name, seq) where consumed_at IS NULL AND closed_at IS NULL", "index alt_signals_closed_idx (closed_at) where closed_at IS NOT NULL", "check alt_signals_closed_chk (closed_at IS NULL AND closed_reason IS NULL) OR (closed_at IS NOT NULL AND closed_reason IN ('terminal', 'cancelled') AND consumed_at IS NULL)", "foreign key alt_signals_instance_id_fkey (instance_id) references workflows(id) on delete cascade"]))
    expect(describePgTable(renamed.temporalHeads)).toEqual(expect.arrayContaining(["table alt_heads", "check alt_heads_revision_check revision > 0", "check alt_heads_check revision > 1 OR kind = 'created'"]))
    expect(getTableConfig(renamed.temporalHeads).primaryKeys[0]!.getName()).toBe("alt_heads_pkey")
    expect(getTableConfig(renamed.leaseRecords).name).toBe("alt_leases")
    expect(getTableConfig(renamed.workflows).name).toBe("workflows")
  })

  it("rejects unsafe schema and table names and unknown table keys", () => {
    expect(() => createPgFrameworkSchema({ schema: "bad-schema" })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe PostgreSQL schema name") }))
    expect(() => createPgFrameworkSchema({ tables: { workflows: "bad name" } })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe PostgreSQL table name") }))
    expect(() => createPgFrameworkSchema({ tables: { records: "records" } as never })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unknown PostgreSQL framework table \"records\"") }))
  })
})

const DOMAINS = FRAMEWORK_DOMAINS.join(", ")
const COMMAND = "Fix: run `xonava migrate apply --yes`, or name in `domains` only the domains this application uses."
const named = (key: string) => `framework schema check failed for datasource ${key}: ${noSchema("public.xonava_schema_version").replace("Fix: run", `Fix: for datasource ${key}, run`)}`
const noSchema = (table: string) => `PostgreSQL framework schema version table ${table} is missing, so this database holds no framework schema (needed: ${DOMAINS}). ${COMMAND}`

describe("assertPgFrameworkSchemaVersion", () => {
  const all = PG_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id }))

  it("passes when every reference migration is recorded, reading the default table", async () => {
    const client = scripted(true, [...all, { migration_id: "0099_later" }])
    await expect(assertPgFrameworkSchemaVersion(client)).resolves.toBeUndefined()
    expect(client.calls).toEqual([
      { text: "SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present", values: ["public", "xonava_schema_version"] },
      { text: "SELECT migration_id FROM \"public\".\"xonava_schema_version\"" },
    ])
  })

  it("reads a renamed table in another schema", async () => {
    const client = scripted(true, all)
    await assertPgFrameworkSchemaVersion(client, { schema: "framework_test", table: "versions" })
    expect(client.calls).toEqual([
      { text: "SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present", values: ["framework_test", "versions"] },
      { text: "SELECT migration_id FROM \"framework_test\".\"versions\"" },
    ])
  })

  it("names the missing table and every required migration without reading it", async () => {
    for (const present of [false, undefined, "t"]) {
      const client = scripted(present)
      await rejection(assertPgFrameworkSchemaVersion(client, { schema: "framework_test" }), noSchema("framework_test.xonava_schema_version"))
      expect(client.calls).toHaveLength(1)
    }
  })

  it("names the domains that are not recorded, with their migrations", async () => {
    await rejection(assertPgFrameworkSchemaVersion(scripted(true, all.filter((row) => !/^(cache|quotas)\//.test(row.migration_id)))), `PostgreSQL framework schema is missing the domains cache, quotas (not recorded in public.xonava_schema_version: cache/0001_baseline, quotas/0001_baseline). ${COMMAND}`)
    await rejection(assertPgFrameworkSchemaVersion(scripted(true, [])), `PostgreSQL framework schema is missing the domains ${DOMAINS} (not recorded in public.xonava_schema_version: ${PG_FRAMEWORK_MIGRATIONS.join(", ")}). ${COMMAND}`)
  })

  it("checks only the selected domains and the ones they need", async () => {
    const held = ["base", "legal-holds", "jobs"].map((name) => ({ migration_id: `${name}/0001_baseline` }))
    await expect(assertPgFrameworkSchemaVersion(scripted(true, held), { domains: ["jobs"] })).resolves.toBeUndefined()
    await rejection(assertPgFrameworkSchemaVersion(scripted(true, held), { domains: ["schedules"] }), "PostgreSQL framework schema is missing the domains schedules (not recorded in public.xonava_schema_version: schedules/0001_baseline). Fix: run `xonava migrate apply --domains schedules --yes`, or name in `domains` only the domains this application uses.")
  })

  it("rejects unsafe names and malformed required lists before querying", async () => {
    const client = scripted(true, all)
    await rejection(assertPgFrameworkSchemaVersion(client, { schema: "a;b" }), "Unsafe PostgreSQL schema name")
    await rejection(assertPgFrameworkSchemaVersion(client, { table: "a\"b" }), "Unsafe PostgreSQL table name")
    await rejection(assertPgFrameworkSchemaVersion(client, { domains: [] as never }), "Framework domains must be a non-empty list")
    expect(client.calls).toEqual([])
  })

  it("provides an opt-in startup check that runs the assertion", async () => {
    const passing = scripted(true, all)
    const check = createPgFrameworkSchemaCheck(passing, { schema: "framework_test" })
    expect(check.key).toBe(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY)
    expect(passing.calls).toEqual([])
    await expect(check.check()).resolves.toBeUndefined()
    expect(passing.calls[0]!.values).toEqual(["framework_test", "xonava_schema_version"])
    await rejection(createPgFrameworkSchemaCheck(scripted(false)).check(), noSchema("public.xonava_schema_version"))
  })

  it("keys the startup check per datasource and names the datasource in its failure", async () => {
    const check = createPgFrameworkSchemaCheck(scripted(false), { datasourceKey: "reporting" })
    expect(check.key).toBe("framework-schema-version:reporting")
    await rejection(check.check(), named("reporting"))
  })

  it("provides a guard that checks once, fails closed while the schema is behind, and adds no query after it passed", async () => {
    let present = false
    const client = scripted(false, all)
    const live: PgSchemaVersionClient = { query: (text, values) => { const asked = client.query(text, values); return text.startsWith("SELECT to_regclass") ? Promise.resolve({ rows: [{ present }] }) : asked } }
    const guard = createPgSchemaGuard(live, { datasourceKey: "primary" })
    expect(guard.datasourceKey).toBe("primary")
    expect(guard.startupCheck.key).toBe("framework-schema-version:primary")
    const missing = named("primary")
    await rejection(guard.assert(), missing)
    await rejection(guard.assert(), missing)
    present = true
    await expect(guard.assert()).resolves.toBeUndefined()
    const queries = client.calls.length
    await expect(guard.assert()).resolves.toBeUndefined()
    await expect(guard.startupCheck.check()).resolves.toBeUndefined()
    expect(client.calls).toHaveLength(queries)
  })

  it("has no datasource key on a guard created without one", () => {
    const guard = createPgSchemaGuard(scripted(true, all))
    expect(guard.datasourceKey).toBeUndefined()
    expect(guard.startupCheck.key).toBe(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY)
  })
})
