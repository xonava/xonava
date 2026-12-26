import { ConfigurationError } from "@xonava/core/domain"
import { getTableConfig } from "drizzle-orm/sqlite-core"
import { describe, expect, it } from "vitest"
import * as schemaEntry from "../schema"
import { createD1FrameworkSchema, D1_FRAMEWORK_MIGRATIONS, D1_FRAMEWORK_TABLES } from "../schema"
import { assertD1FrameworkSchemaVersion, createD1FrameworkSchemaCheck, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, type D1SchemaVersionDatabase } from "../frameworkSchemaVersion"
import { describeSQLiteTable } from "../../__tests__/support/describeDrizzleTable"
import { FRAMEWORK_DOMAINS } from "../../drizzle-shared/frameworkDomains"

const rejection = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

const EXISTS = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"

/** A D1 binding whose existence probe finds the table when `present` is true; `results` overrides the version rows' envelope. */
function scripted(present: boolean, rows: unknown[] = [], results: (rows: unknown[]) => { results?: unknown[] } = (value) => ({ results: value })): D1SchemaVersionDatabase & { calls: { sql: string; values: unknown[] }[] } {
  const calls: { sql: string; values: unknown[] }[] = []
  return {
    calls,
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all() {
              calls.push({ sql, values })
              return sql === EXISTS ? { results: present ? [{ name: values[0] }] : [] } : results(rows)
            },
          }
        },
      }
    },
  }
}

describe("D1 framework schema", () => {
  it("declares every framework table as the reference migrations create it", () => {
    const schema = createD1FrameworkSchema()
    expect(Object.keys(schema)).toEqual(Object.keys(D1_FRAMEWORK_TABLES))
    expect(Object.fromEntries(Object.entries(schema).map(([key, table]) => [key, describeSQLiteTable(table)]))).toMatchSnapshot()
  })

  it("exports the default tables at the top level for drizzle-kit", () => {
    const schema = createD1FrameworkSchema()
    const exported = Object.entries(schemaEntry).filter(([name]) => name.startsWith("xonava"))
    expect(exported.map(([name]) => name)).toEqual(Object.keys(schema).map((key) => `xonava${key[0]!.toUpperCase()}${key.slice(1)}`))
    for (const [name, table] of exported) expect(describeSQLiteTable(table as never)).toEqual(describeSQLiteTable(schema[`${name[6]!.toLowerCase()}${name.slice(7)}` as keyof typeof schema]))
  })

  it("lists the reference migrations in order", () => {
    expect(D1_FRAMEWORK_MIGRATIONS).toEqual(FRAMEWORK_DOMAINS.map((domain) => `${domain}/0001_baseline`))
    expect(Object.isFrozen(D1_FRAMEWORK_MIGRATIONS)).toBe(true)
    expect(Object.isFrozen(D1_FRAMEWORK_TABLES)).toBe(true)
  })

  it("renames tables and derives their index, check and foreign key names from the new names", () => {
    const renamed = createD1FrameworkSchema({ tables: { workflows: "alt_workflows", workflowSignals: "alt_signals", jobProgress: "alt_progress", sequences: "alt_sequences" } })
    expect(describeSQLiteTable(renamed.workflowSignals)).toEqual(expect.arrayContaining(["table alt_signals", "unique index alt_signals_seq_uq (seq)", "foreign key alt_signals_instance_id_fk (instance_id) references alt_workflows(id) on delete cascade"]))
    expect(describeSQLiteTable(renamed.workflows)).toEqual(expect.arrayContaining(["index alt_workflows_due_idx (status, wake_at_ms, lease_expires_at_ms, updated_at_ms)"]))
    expect(describeSQLiteTable(renamed.jobProgress)).toEqual(expect.arrayContaining(["table alt_progress", "column job_id text [SQLiteText] not null primary key"]))
    expect(describeSQLiteTable(renamed.jobProgress).some((entry) => entry.startsWith("foreign key"))).toBe(false)
    expect(describeSQLiteTable(renamed.sequences)).toEqual(expect.arrayContaining(["check alt_sequences_value_check value > 0"]))
    expect(getTableConfig(renamed.leaseRecords).name).toBe("framework_lease_records")
  })

  it("rejects unsafe table names and unknown table keys", () => {
    expect(() => createD1FrameworkSchema({ tables: { leaseRecords: "bad name" } })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe D1 table name") }))
    expect(() => createD1FrameworkSchema({ tables: { records: "x" } as never })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unknown D1 framework table \"records\"") }))
  })
})

const DOMAINS = FRAMEWORK_DOMAINS.join(", ")
const COMMAND = "Fix: run `xonava migrate apply --yes`, or name in `domains` only the domains this application uses."
const noSchema = (table: string) => `D1 framework schema version table ${table} is missing, so this database holds no framework schema (needed: ${DOMAINS}). ${COMMAND}`

describe("assertD1FrameworkSchemaVersion", () => {
  const all = D1_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id }))

  it("passes when every reference migration is recorded, reading the default table", async () => {
    const database = scripted(true, [...all, { migration_id: "0099_later" }])
    await expect(assertD1FrameworkSchemaVersion(database)).resolves.toBeUndefined()
    expect(database.calls).toEqual([{ sql: EXISTS, values: ["xonava_schema_version"] }, { sql: "SELECT migration_id FROM \"xonava_schema_version\"", values: [] }])
  })

  it("reads a renamed table", async () => {
    const database = scripted(true, all)
    await assertD1FrameworkSchemaVersion(database, { table: "framework_versions" })
    expect(database.calls).toEqual([{ sql: EXISTS, values: ["framework_versions"] }, { sql: "SELECT migration_id FROM \"framework_versions\"", values: [] }])
  })

  it("names the missing table and every required migration without reading it", async () => {
    const database = scripted(false)
    await rejection(assertD1FrameworkSchemaVersion(database), noSchema("xonava_schema_version"))
    expect(database.calls).toHaveLength(1)
  })

  it("names the domains that are not recorded, with their migrations", async () => {
    await rejection(assertD1FrameworkSchemaVersion(scripted(true, all.filter((row) => !/^(cache|quotas)\//.test(row.migration_id)))), `D1 framework schema is missing the domains cache, quotas (not recorded in xonava_schema_version: cache/0001_baseline, quotas/0001_baseline). ${COMMAND}`)
    await rejection(assertD1FrameworkSchemaVersion(scripted(true, [])), `D1 framework schema is missing the domains ${DOMAINS} (not recorded in xonava_schema_version: ${D1_FRAMEWORK_MIGRATIONS.join(", ")}). ${COMMAND}`)
  })

  it("treats a binding that returns no results envelope for the probe as a missing table", async () => {
    const database: D1SchemaVersionDatabase = { prepare: () => ({ bind: () => ({ all: async () => ({}) }) }) }
    await rejection(assertD1FrameworkSchemaVersion(database), noSchema("xonava_schema_version"))
  })

  it("checks only the selected domains and the ones they need", async () => {
    const held = ["base", "legal-holds", "jobs"].map((name) => ({ migration_id: `${name}/0001_baseline` }))
    await expect(assertD1FrameworkSchemaVersion(scripted(true, held), { domains: ["jobs"] })).resolves.toBeUndefined()
    await rejection(assertD1FrameworkSchemaVersion(scripted(true, held), { domains: ["schedules"] }), "D1 framework schema is missing the domains schedules (not recorded in xonava_schema_version: schedules/0001_baseline). Fix: run `xonava migrate apply --domains schedules --yes`, or name in `domains` only the domains this application uses.")
  })

  it("rejects unsafe names and malformed required lists before querying", async () => {
    const database = scripted(true, all)
    await rejection(assertD1FrameworkSchemaVersion(database, { table: "x\";--" }), "Unsafe D1 table name")
    await rejection(assertD1FrameworkSchemaVersion(database, { domains: "jobs" as never }), "Framework domains must be a non-empty list")
    expect(database.calls).toEqual([])
  })

  it("provides an opt-in startup check that runs the assertion", async () => {
    const passing = scripted(true, all)
    const check = createD1FrameworkSchemaCheck(passing, { table: "framework_versions" })
    expect(check.key).toBe(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY)
    expect(passing.calls).toEqual([])
    await expect(check.check()).resolves.toBeUndefined()
    expect(passing.calls[0]!.values).toEqual(["framework_versions"])
    await rejection(createD1FrameworkSchemaCheck(scripted(false)).check(), noSchema("xonava_schema_version"))
  })
})
