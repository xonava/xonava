import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { assertD1FrameworkSchemaVersion } from "@xonava/adapters/drizzle-d1"
import { applyShippedD1Migrations, d1MigrationStatements } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>
type Row = Record<string, unknown>
const all = async (db: D1, sql: string, ...values: unknown[]): Promise<Row[]> => (await db.prepare(sql).bind(...values).all()).results as Row[]
const NEW_TABLES = ["jobs", "job_executions", "schedules", "idempotency_receipts", "idempotency_assertions", "audit_records", "outbox_events", "tag_generations"]

describe("D1 migration 0010_remaining_framework_tables", () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: { UPGRADED: "remaining-upgraded", FRESH: "remaining-fresh" } }))
  let upgraded: D1
  let fresh: D1
  const tables = async (db: D1) => (await all(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")).map((row) => String(row.name))
  const columns = async (db: D1, table: string) => (await all(db, `PRAGMA table_info('${table}')`)).map((column) => String(column.name))
  const applyFile = async (db: D1) => {
    const file = (await readShippedMigrations("d1")).find((migration) => migration.name === "0010_remaining_framework_tables.sql")!
    for (const statement of d1MigrationStatements(file.sql)) await db.exec(statement)
  }

  beforeAll(async () => {
    upgraded = await mf.getD1Database("UPGRADED")
    fresh = await mf.getD1Database("FRESH")
    // A database that ran 0001 to 0009, with the deployment's own jobs table (the standard column names, one extra column) and its own audit table (both carry the columns the 0014 indexes name).
    await applyShippedD1Migrations(upgraded, 9)
    await upgraded.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, priority INTEGER, next_attempt_at INTEGER, correlation_id TEXT, run_at INTEGER, partition_key TEXT, scope TEXT, tenant_id TEXT, idempotency_scope TEXT, idempotency_key TEXT, owner_note TEXT, completed_at INTEGER)")
    await upgraded.exec("INSERT INTO jobs (id, owner_note) VALUES ('job-1', 'mine')")
    await upgraded.exec("CREATE TABLE audit_records (id TEXT PRIMARY KEY, payload TEXT, created_at INTEGER)")
    await upgraded.exec("INSERT INTO audit_records (id, payload) VALUES ('a-1', 'mine')")
    await applyShippedD1Migrations(fresh)
  })
  afterAll(async () => { await mf.dispose() })

  it("creates the remaining tables on a database that ran 0001 to 0009", async () => {
    expect(await tables(upgraded)).not.toContain("schedules")
    await applyFile(upgraded)
    const after = await tables(upgraded)
    for (const table of NEW_TABLES) expect(after).toContain(table)
    expect(await columns(upgraded, "schedules")).toContain("failure_count")
  })

  it("leaves a table of the same name that the deployment created exactly as it is", async () => {
    expect(await columns(upgraded, "jobs")).toContain("owner_note")
    expect(await columns(upgraded, "jobs")).not.toContain("authority")
    expect(await all(upgraded, "SELECT id, owner_note FROM jobs")).toEqual([{ id: "job-1", owner_note: "mine" }])
    expect(await columns(upgraded, "audit_records")).toEqual(["id", "payload", "created_at"])
    expect(await all(upgraded, "SELECT payload FROM audit_records")).toEqual([{ payload: "mine" }])
  })

  it("does not touch the fixture-only tables of 0001: the shipped tables have other names", async () => {
    for (const db of [upgraded, fresh]) {
      const names = await tables(db)
      for (const fixtureOnly of ["framework_idempotency", "framework_outbox", "framework_audit", "framework_cache_generations"]) expect(names).toContain(fixtureOnly)
      expect(await columns(db, "framework_idempotency")).toEqual(["scope", "key", "fingerprint", "status", "response"])
    }
  })

  it("installs the ownership fence on the idempotency assertion table", async () => {
    for (const db of [upgraded, fresh]) {
      expect(await all(db, "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name = 'idempotency_assertions_ownership_fence'")).toEqual([{ name: "idempotency_assertions_ownership_fence", tbl_name: "idempotency_assertions" }])
      await expect(db.exec("INSERT INTO idempotency_assertions (scope, key, fingerprint, token) VALUES ('s', 'k', 'f', 't')")).rejects.toThrow(/idempotency ownership lost/)
    }
  })

  it("is safe to re-run and records itself once", async () => {
    await applyFile(upgraded)
    await applyFile(fresh)
    // The files after 0010 apply on top of it, as they do on a deployment that upgrades one release at a time.
    await applyShippedD1Migrations(upgraded, Number.POSITIVE_INFINITY, 10)
    for (const db of [upgraded, fresh]) {
      expect(await all(db, "SELECT COUNT(*) AS n FROM xonava_schema_version WHERE migration_id = '0010_remaining_framework_tables'")).toEqual([{ n: 1 }])
      await expect(assertD1FrameworkSchemaVersion(db)).resolves.toBeUndefined()
    }
    expect(await columns(upgraded, "jobs")).toContain("owner_note")
  })

  it("gives a new database every column the earlier files add to jobs and schedules", async () => {
    expect(await columns(fresh, "jobs")).toEqual(expect.arrayContaining(["scope_key", "authority", "partition_key"]))
    expect(await columns(fresh, "schedules")).toEqual(expect.arrayContaining(["scope_key", "failure_count", "authority"]))
    expect((await all(fresh, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((row) => row.name)).toEqual(
      ["jobs_claim_idx", "jobs_completed_idx", "jobs_correlation_idx", "jobs_due_idx", "jobs_idempotency_uq", "jobs_list_idx", "jobs_list_status_idx", "jobs_partition_head_idx", "jobs_tenant_claim_idx", "jobs_waiting_idx"])
  })
})
