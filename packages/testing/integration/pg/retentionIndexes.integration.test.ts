import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { pgTable, text } from "drizzle-orm/pg-core"
import { pgCursorSortIndexSql } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "./database.js"

/**
 * The indexes of migration 0013 are usable by the queries the stores run: with sequential scans disabled the planner can only choose an
 * index scan where an index serves the predicate, so a plan that names the index proves the predicate and the index match.
 */
const S = "framework_test"
const cases: ReadonlyArray<readonly [string, string, string]> = [
  ["job execution prune by job", `SELECT 1 FROM ${S}.job_executions WHERE job_id = ANY(ARRAY['a','b'])`, "job_executions_job_idx"],
  ["audit prune", `SELECT id FROM ${S}.audit_records WHERE created_at < now() - interval '1 day' LIMIT 10`, "audit_records_created_idx"],
  ["idempotency completed prune", `SELECT 1 FROM ${S}.idempotency_receipts WHERE status = 'completed' AND completed_at < now() - interval '1 day' LIMIT 10`, "idempotency_receipts_completed_idx"],
  ["idempotency abandoned prune", `SELECT 1 FROM ${S}.idempotency_receipts WHERE status = 'in-progress' AND created_at < now() - interval '1 day' LIMIT 10`, "idempotency_receipts_abandoned_idx"],
  ["idempotency finalizer poll", `SELECT 1 FROM ${S}.idempotency_receipts WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL AND (finalizer_claim_expires_at IS NULL OR finalizer_claim_expires_at < now()) LIMIT 10`, "idempotency_receipts_finalizer_idx"],
  ["outbox table prune", `SELECT id FROM ${S}.outbox_events WHERE created_at < now() - interval '1 day' ORDER BY created_at, id LIMIT 10`, "outbox_events_created_idx"],
  ["inbox delivery prune", `SELECT record_key FROM ${S}.inbox_records WHERE record->>'state' = 'processed' AND record->>'processedAt' < '2026-01-01T00:00:00.000Z' LIMIT 10`, "inbox_records_processed_idx"],
  ["outbox delivery prune", `SELECT record_key FROM ${S}.outbox_delivery_records WHERE record->>'state' = 'published' AND record->>'publishedAt' < '2026-01-01T00:00:00.000Z' LIMIT 10`, "outbox_delivery_records_published_idx"],
  ["job claim order", `SELECT id FROM ${S}.jobs WHERE status IN ('pending', 'retrying', 'running') ORDER BY priority, run_at, id LIMIT 10`, "jobs_claim_idx"],
  ["inbox due discovery", `SELECT record_key FROM ${S}.inbox_records WHERE record->>'state' IN ('pending', 'retry_scheduled') AND COALESCE(record->>'nextAttemptAt', '') <= '2026-01-01T00:00:00.000Z' ORDER BY COALESCE(record->>'nextAttemptAt', ''), record_key LIMIT 10`, "inbox_records_due_idx"],
  ["outbox due discovery", `SELECT record_key FROM ${S}.outbox_delivery_records WHERE record->>'state' IN ('pending', 'retry_scheduled') AND COALESCE(record->>'nextAttemptAt', '') <= '2026-01-01T00:00:00.000Z' ORDER BY COALESCE(record->>'nextAttemptAt', ''), record_key LIMIT 10`, "outbox_delivery_records_due_idx"],
  ["job list", `SELECT id FROM ${S}.jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND id < 'z' ORDER BY id DESC LIMIT 11`, "jobs_list_idx"],
  ["job list by status", `SELECT id FROM ${S}.jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND status = 'failed' AND id < 'z' ORDER BY id DESC LIMIT 11`, "jobs_list_status_idx"],
  ["workflow list by status", `SELECT id FROM ${S}.workflows WHERE status = 'failed' AND id > 'a' ORDER BY id LIMIT 11`, "workflows_status_id_idx"],
  ["workflow list by type", `SELECT id FROM ${S}.workflows WHERE workflow_type = 'order' AND id > 'a' ORDER BY id LIMIT 11`, "workflows_type_id_idx"],
  ["workflow instance prune", `SELECT id FROM ${S}.workflows WHERE status IN ('succeeded','failed','cancelled','compensation_failed') AND updated_at < now() - interval '1 day' ORDER BY updated_at, id LIMIT 10`, "workflows_status_updated_idx"],
  ["temporal snapshot floors", `SELECT scope_id, entity_type, entity_id, max(revision) FROM ${S}.temporal_snapshots WHERE occurred_at < now() - interval '1 day' GROUP BY 1, 2, 3`, "temporal_snapshots_occurred_idx"],
  ["sequence period prune", `SELECT scope_id FROM ${S}.sequences WHERE name = 'inv' AND period < '2026-03' LIMIT 10`, "sequences_name_period_idx"],
]

describe("PostgreSQL retention and admin indexes (0013)", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${S}.cursor_items`); await pool.end() })

  async function plan(sql: string): Promise<string> {
    const client = await pool.connect()
    try {
      // A few rows: forbid the sequential scan and the sort, so the plan shows whether an index can serve the statement in its order.
      await client.query("SET enable_seqscan = off")
      await client.query("SET enable_sort = off")
      return (await client.query(`EXPLAIN ${sql}`)).rows.map((row) => String(row["QUERY PLAN"])).join("\n")
    } finally { client.release() }
  }

  it.each(cases)("%s uses its index", async (_label, sql, index) => { expect(await plan(sql)).toContain(index) })

  it("job prune uses its index", async () => {
    // On a nearly empty table every index costs the same and the planner may take any of them: give it finished jobs, few of them old.
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      await client.query(`INSERT INTO ${S}.jobs (id, job_type, job_version, tenant_id, scope, payload, status, run_at, idempotency_scope, fingerprint, completed_at)
        SELECT 'prune-plan-' || n, 'plan', 1, 't' || n % 20, 'tenant', '{}', 'succeeded', now(), 'plan', 'f', now() - CASE WHEN n % 100 = 0 THEN interval '2 days' ELSE interval '1 hour' END FROM generate_series(1, 5000) AS n`)
      await client.query(`ANALYZE ${S}.jobs`)
      const plan = (await client.query(`EXPLAIN SELECT id FROM ${S}.jobs WHERE status IN ('succeeded','failed','dead_letter','cancelled') AND completed_at < now() - interval '1 day' LIMIT 10`)).rows.map((row) => String(row["QUERY PLAN"])).join("\n")
      expect(plan).toContain("jobs_completed_idx")
    } finally {
      await client.query("ROLLBACK")
      client.release()
    }
  })

  it("the idempotency prune's OR of completed and abandoned receipts is served by both partial indexes", async () => {
    const text = await plan(`SELECT 1 FROM ${S}.idempotency_receipts WHERE ((status = 'completed' AND completed_at < now() - interval '1 day') OR (status = 'in-progress' AND created_at < now() - interval '1 day')) LIMIT 10`)
    expect(text).toContain("idempotency_receipts_completed_idx")
    expect(text).toContain("idempotency_receipts_abandoned_idx")
  })

  it("serves a text cursor page from the generated code-point expression index, which the default index cannot", async () => {
    const items = pgTable("cursor_items", { id: text("id").primaryKey(), name: text("name").notNull() })
    await pool.query(`DROP TABLE IF EXISTS ${S}.cursor_items; CREATE TABLE ${S}.cursor_items (id text PRIMARY KEY, name text NOT NULL)`)
    const entity = { definition: { name: "Item", pagination: { strategy: "cursor", uniqueFields: ["name"] } }, table: items, columnMap: { id: items.id, name: items.name } }
    const page = `SELECT id FROM ${S}.cursor_items WHERE (name COLLATE "C") > 'm' ORDER BY (name COLLATE "C") LIMIT 11`
    expect(await plan(page)).not.toContain("cursor_items_name_cursor_idx")
    const statements = pgCursorSortIndexSql(entity, { schema: S })
    expect(statements).toHaveLength(1)
    for (const statement of statements) await pool.query(statement)
    for (const statement of statements) await pool.query(statement)
    expect(await plan(page)).toContain("cursor_items_name_cursor_idx")
  })
})
