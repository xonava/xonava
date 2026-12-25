import { ConfigurationError } from "@xonava/core/domain"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { describe, expect, it } from "vitest"
import * as schemaEntry from "../schema"
import { createMySqlFrameworkSchema, MYSQL_FRAMEWORK_MIGRATIONS, MYSQL_FRAMEWORK_TABLES } from "../schema"
import { assertMySqlFrameworkSchemaVersion, createMySqlFrameworkSchemaCheck, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, type MySqlSchemaVersionClient } from "../frameworkSchemaVersion"
import { describeMySqlTable } from "../../__tests__/support/describeDrizzleTable"

const rejection = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

const EXISTS = "SELECT 1 AS present FROM information_schema.TABLES WHERE TABLE_SCHEMA=COALESCE(?,DATABASE()) AND TABLE_NAME=?"

/** mysql2 answers `[rows, fields]`; the existence probe finds the table when `present` is true. */
function scripted(present: boolean, rows: unknown[] = [], shape: (rows: unknown[]) => unknown = (value) => [value, []]): MySqlSchemaVersionClient & { calls: { sql: string; values?: unknown[] }[] } {
  const calls: { sql: string; values?: unknown[] }[] = []
  return {
    calls,
    async query(sql: string, values?: unknown[]) {
      calls.push(values === undefined ? { sql } : { sql, values })
      return sql === EXISTS ? shape(present ? [{ present: 1 }] : []) : shape(rows)
    },
  }
}

describe("MySQL framework schema", () => {
  it("declares every framework table as the reference migrations leave it after 0008", () => {
    const schema = createMySqlFrameworkSchema()
    expect(Object.keys(schema)).toEqual(Object.keys(MYSQL_FRAMEWORK_TABLES))
    expect(Object.fromEntries(Object.entries(schema).map(([key, table]) => [key, describeMySqlTable(table)]))).toMatchSnapshot()
  })

  it("exports the default tables at the top level for drizzle-kit", () => {
    const schema = createMySqlFrameworkSchema()
    const exported = Object.entries(schemaEntry).filter(([name]) => name.startsWith("xonava"))
    expect(exported.map(([name]) => name)).toEqual(Object.keys(schema).map((key) => `xonava${key[0]!.toUpperCase()}${key.slice(1)}`))
    for (const [name, table] of exported) expect(describeMySqlTable(table as never)).toEqual(describeMySqlTable(schema[`${name[6]!.toLowerCase()}${name.slice(7)}` as keyof typeof schema]))
  })

  it("lists the reference migrations in order", () => {
    expect(MYSQL_FRAMEWORK_MIGRATIONS).toEqual(["0001_framework", "0002_workflow_signal_buffering", "0003_schedule_next_run_nullable", "0004_job_partition_head_index", "0005_job_scope_key", "0006_byte_exact_identifiers", "0007_schema_version", "0008_schedule_failure_count", "0009_workflow_signal_scope", "0010_durable_execution_authority", "0011_utc_timestamp_defaults", "0012_quarantine_and_retention", "0013_idempotency_scope_width", "0014_workflow_children", "0015_indexes_and_retention", "0016_dispatch_indexes", "0017_audit_chain", "0018_tenant_fairness", "0019_audit_reason", "0020_approvals", "0021_machine_identity", "0022_webhooks", "0023_data_governance", "0024_trace_context", "0025_audit_coverage", "0026_notifications", "0027_quotas"])
    expect(Object.isFrozen(MYSQL_FRAMEWORK_MIGRATIONS)).toBe(true)
    expect(Object.isFrozen(MYSQL_FRAMEWORK_TABLES)).toBe(true)
  })

  it("qualifies the tables with a database only when one is given", () => {
    expect(getTableConfig(createMySqlFrameworkSchema().jobs).schema).toBeUndefined()
    for (const table of Object.values(createMySqlFrameworkSchema({ database: "framework_alt" }))) expect(getTableConfig(table).schema).toBe("framework_alt")
  })

  it("renames tables and derives their index and check names from the new names", () => {
    const renamed = createMySqlFrameworkSchema({ tables: { jobs: "alt_jobs", sequences: "alt_sequences", outbox: "alt_outbox" } })
    expect(describeMySqlTable(renamed.jobs)).toEqual(expect.arrayContaining(["table alt_jobs", "index alt_jobs_due_idx (status, next_attempt_at, priority)", "unique alt_jobs_active_partition_uq (active_partition, scope, active_partition_tenant)"]))
    expect(describeMySqlTable(renamed.sequences)).toEqual(expect.arrayContaining(["table alt_sequences", "check alt_sequences_chk_1 value > 0"]))
    expect(describeMySqlTable(renamed.outbox)).toEqual(expect.arrayContaining(["unique alt_outbox_scope_key_uq (idempotency_scope, idempotency_key)"]))
    expect(getTableConfig(renamed.schedules).name).toBe("schedules")
  })

  it("rejects unsafe names and unknown table keys", () => {
    expect(() => createMySqlFrameworkSchema({ database: "bad-db" })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe MySQL database name") }))
    expect(() => createMySqlFrameworkSchema({ tables: { jobs: "bad name" } })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe MySQL table name") }))
    expect(() => createMySqlFrameworkSchema({ tables: { records: "records" } as never })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unknown MySQL table override \"records\"") }))
  })
})

describe("assertMySqlFrameworkSchemaVersion", () => {
  const all = MYSQL_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id }))
  const allMissing = MYSQL_FRAMEWORK_MIGRATIONS.join(", ")

  it("passes when every reference migration is recorded, reading the connection's database", async () => {
    const client = scripted(true, [...all, { migration_id: "0099_later" }])
    await expect(assertMySqlFrameworkSchemaVersion(client)).resolves.toBeUndefined()
    expect(client.calls).toEqual([{ sql: EXISTS, values: [null, "xonava_schema_version"] }, { sql: "SELECT migration_id FROM `xonava_schema_version`" }])
  })

  it("reads a renamed table in another database", async () => {
    const client = scripted(true, all)
    await assertMySqlFrameworkSchemaVersion(client, { database: "framework_alt", table: "versions" })
    expect(client.calls).toEqual([{ sql: EXISTS, values: ["framework_alt", "versions"] }, { sql: "SELECT migration_id FROM `framework_alt`.`versions`" }])
  })

  it("names the missing table and every required migration without reading it", async () => {
    const client = scripted(false)
    await rejection(assertMySqlFrameworkSchemaVersion(client), `MySQL framework schema version table xonava_schema_version is missing, so the schema version cannot be verified (missing: ${allMissing}). Fix: apply the reference migrations.`)
    await rejection(assertMySqlFrameworkSchemaVersion(client, { database: "framework_alt" }), `MySQL framework schema version table framework_alt.xonava_schema_version is missing, so the schema version cannot be verified (missing: ${allMissing}). Fix: apply the reference migrations.`)
    expect(client.calls.map((call) => call.sql)).toEqual([EXISTS, EXISTS])
    await rejection(assertMySqlFrameworkSchemaVersion(scripted(true, all, () => ({}))), `MySQL framework schema version table xonava_schema_version is missing, so the schema version cannot be verified (missing: ${allMissing}). Fix: apply the reference migrations.`)
  })

  it("names the migrations that are not recorded", async () => {
    await rejection(assertMySqlFrameworkSchemaVersion(scripted(true, all.slice(0, 5))), "MySQL framework schema is missing reference migrations: 0006_byte_exact_identifiers, 0007_schema_version, 0008_schedule_failure_count, 0009_workflow_signal_scope, 0010_durable_execution_authority, 0011_utc_timestamp_defaults, 0012_quarantine_and_retention, 0013_idempotency_scope_width, 0014_workflow_children, 0015_indexes_and_retention, 0016_dispatch_indexes, 0017_audit_chain, 0018_tenant_fairness, 0019_audit_reason, 0020_approvals, 0021_machine_identity, 0022_webhooks, 0023_data_governance, 0024_trace_context, 0025_audit_coverage, 0026_notifications, 0027_quotas (not recorded in xonava_schema_version). Fix: apply the reference migrations.")
    await rejection(assertMySqlFrameworkSchemaVersion(scripted(true, [])), `MySQL framework schema is missing reference migrations: ${allMissing} (not recorded in xonava_schema_version). Fix: apply the reference migrations.`)
    await rejection(assertMySqlFrameworkSchemaVersion(scripted(true, all, (rows) => [rows.length === 1 ? rows : "not rows", []])), `MySQL framework schema is missing reference migrations: ${allMissing} (not recorded in xonava_schema_version). Fix: apply the reference migrations.`)
  })

  it("checks an explicit list of required migrations", async () => {
    await expect(assertMySqlFrameworkSchemaVersion(scripted(true, [{ migration_id: "0001_framework" }]), { requiredMigrations: ["0001_framework"] })).resolves.toBeUndefined()
    await rejection(assertMySqlFrameworkSchemaVersion(scripted(true, all), { requiredMigrations: ["0009_next"] }), "MySQL framework schema is missing reference migrations: 0009_next (not recorded in xonava_schema_version). Fix: apply the reference migrations.")
  })

  it("rejects unsafe names and malformed required lists before querying", async () => {
    const client = scripted(true, all)
    await rejection(assertMySqlFrameworkSchemaVersion(client, { database: "a`b" }), "Unsafe MySQL database name")
    await rejection(assertMySqlFrameworkSchemaVersion(client, { table: "a b" }), "Unsafe MySQL table name")
    await rejection(assertMySqlFrameworkSchemaVersion(client, { requiredMigrations: ["x", "x"] }), "MySQL required framework migrations must be a non-empty list of distinct migration ids")
    expect(client.calls).toEqual([])
  })

  it("provides an opt-in startup check that runs the assertion", async () => {
    const passing = scripted(true, all)
    const check = createMySqlFrameworkSchemaCheck(passing, { database: "framework_alt" })
    expect(check.key).toBe(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY)
    expect(passing.calls).toEqual([])
    await expect(check.check()).resolves.toBeUndefined()
    expect(passing.calls[0]!.values).toEqual(["framework_alt", "xonava_schema_version"])
    await rejection(createMySqlFrameworkSchemaCheck(scripted(false)).check(), `MySQL framework schema version table xonava_schema_version is missing, so the schema version cannot be verified (missing: ${allMissing}). Fix: apply the reference migrations.`)
  })
})
