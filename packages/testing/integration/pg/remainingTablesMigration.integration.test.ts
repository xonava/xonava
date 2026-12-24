import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { assertPgFrameworkSchemaVersion } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

// Own schemas: other suites use the same server concurrently.
const UPGRADED = "eq_remaining_upgraded"
const FRESH = "eq_remaining_fresh"
const NEW_TABLES = ["jobs", "job_executions", "schedules", "idempotency_receipts", "audit_records", "outbox_events", "tag_generations"]

describe("PostgreSQL migration 0010_remaining_framework_tables", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const tables = async (schema: string) => (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name", [schema])).rows.map((row) => String(row.table_name))
  const columns = async (schema: string, table: string) => (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [schema, table])).rows.map((row) => String(row.column_name))
  const file = async () => (await readShippedMigrations("postgres")).find((migration) => migration.name === "0010_remaining_framework_tables.sql")!

  beforeAll(async () => {
    for (const schema of [UPGRADED, FRESH]) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    // A database that ran 0001 to 0009 (its own jobs table and its own table of the audit shape, as the documentation asked for before 0010).
    await applyShippedPgMigrations(pool, UPGRADED, 9)
    await pool.query(`CREATE TABLE ${UPGRADED}.jobs (id text PRIMARY KEY, job_type text, owner_note text, status text, priority integer, run_at timestamptz, completed_at timestamptz, scope text, tenant_id text); INSERT INTO ${UPGRADED}.jobs VALUES ('job-1', 'send', 'mine')`)
    await pool.query(`CREATE TABLE ${UPGRADED}.audit_records (id text PRIMARY KEY, payload text, created_at timestamptz); INSERT INTO ${UPGRADED}.audit_records (id, payload) VALUES ('a-1', 'mine')`)
    await applyShippedPgMigrations(pool, FRESH)
  })
  afterAll(async () => {
    for (const schema of [UPGRADED, FRESH]) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  it("creates the remaining tables on a database that ran 0001 to 0009", async () => {
    const before = await tables(UPGRADED)
    expect(before).not.toContain("schedules")
    await pool.query((await file()).sql.replaceAll("framework_test", UPGRADED))
    const after = await tables(UPGRADED)
    for (const table of NEW_TABLES) expect(after).toContain(table)
    expect(await columns(UPGRADED, "schedules")).toContain("failure_count")
    expect(await columns(UPGRADED, "jobs")).not.toContain("scope_key")
  })

  it("leaves a table of the same name that the deployment created exactly as it is", async () => {
    expect(await columns(UPGRADED, "jobs")).toEqual(["id", "job_type", "owner_note", "status", "priority", "run_at", "completed_at", "scope", "tenant_id"])
    expect((await pool.query(`SELECT id, owner_note FROM ${UPGRADED}.jobs`)).rows).toEqual([{ id: "job-1", owner_note: "mine" }])
    expect(await columns(UPGRADED, "audit_records")).toEqual(["id", "payload", "created_at"])
    expect((await pool.query(`SELECT payload FROM ${UPGRADED}.audit_records`)).rows).toEqual([{ payload: "mine" }])
  })

  it("leaves the fixture-only tables of 0001 alone: the shipped tables have other names", async () => {
    for (const schema of [UPGRADED, FRESH]) {
      const names = await tables(schema)
      for (const fixtureOnly of ["idempotency", "outbox", "audit", "cache_generations"]) expect(names).toContain(fixtureOnly)
      expect(await columns(schema, "idempotency")).toEqual(["scope", "key", "fingerprint", "status", "response"])
    }
  })

  it("drops the fixture key from job_progress to j1_jobs, so progress rows of real jobs can be written", async () => {
    for (const schema of [UPGRADED, FRESH]) {
      const keys = (await pool.query("SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'", [`${schema}.job_progress`])).rows
      expect(keys).toEqual([])
      await pool.query(`INSERT INTO ${schema}.job_progress (job_id, attempt, sequence, updated_at) VALUES ('not-a-j1-job', 1, 1, now())`)
    }
  })

  it("is safe to re-run and records itself once", async () => {
    await pool.query((await file()).sql.replaceAll("framework_test", UPGRADED))
    await pool.query((await file()).sql.replaceAll("framework_test", FRESH))
    // The files after 0010 apply on top of it, as they do on a deployment that upgrades one release at a time.
    await applyShippedPgMigrations(pool, UPGRADED, Number.POSITIVE_INFINITY, 10)
    for (const schema of [UPGRADED, FRESH]) {
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.xonava_schema_version WHERE migration_id = '0010_remaining_framework_tables'`)).rows[0].n).toBe(1)
      await expect(assertPgFrameworkSchemaVersion(pool, { schema })).resolves.toBeUndefined()
    }
    expect(await columns(UPGRADED, "jobs")).toEqual(["id", "job_type", "owner_note", "status", "priority", "run_at", "completed_at", "scope", "tenant_id", "trace_context"])
  })

  it("gives a new database every column the earlier files add to jobs, schedules and workflows", async () => {
    expect(await columns(FRESH, "jobs")).toEqual(expect.arrayContaining(["scope_key", "authority", "partition_key"]))
    expect(await columns(FRESH, "schedules")).toEqual(expect.arrayContaining(["scope_key", "failure_count", "authority"]))
    expect((await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'jobs' ORDER BY indexname`, [FRESH])).rows.map((row) => row.indexname)).toEqual(
      ["jobs_claim_idx", "jobs_completed_idx", "jobs_correlation_idx", "jobs_due_idx", "jobs_idempotency_uq", "jobs_list_idx", "jobs_list_status_idx", "jobs_partition_head_idx", "jobs_pkey", "jobs_tenant_claim_idx", "jobs_waiting_idx"])
  })
})
