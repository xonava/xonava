import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { temporaryD1Fixture, type D1Fixture } from "./database.js"

/** The indexes of migration 0014 are usable by the queries the stores run: SQLite's query plan names the index. */
const cases: ReadonlyArray<readonly [string, string, string]> = [
  ["job execution prune by job", "SELECT 1 FROM job_executions WHERE job_id IN ('a','b')", "job_executions_job_idx"],
  ["audit prune", "SELECT id FROM audit_records WHERE created_at < 100 LIMIT 10", "audit_records_created_idx"],
  ["idempotency completed prune", "SELECT 1 FROM idempotency_receipts WHERE status = 'completed' AND completed_at < 100 LIMIT 10", "idempotency_receipts_completed_idx"],
  ["idempotency abandoned prune", "SELECT 1 FROM idempotency_receipts WHERE status = 'in-progress' AND created_at < 100 LIMIT 10", "idempotency_receipts_abandoned_idx"],
  ["idempotency finalizer poll", "SELECT 1 FROM idempotency_receipts WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL AND (finalizer_claim_expires_at IS NULL OR finalizer_claim_expires_at < 100) LIMIT 10", "idempotency_receipts_finalizer_idx"],
  ["guard row prune", "SELECT rowid FROM idempotency_assertions WHERE created_at_ms IS NULL OR created_at_ms < 100 LIMIT 10", "idempotency_assertions_created_idx"],
  ["job prune", "SELECT id FROM jobs WHERE status IN ('succeeded','failed','dead_letter','cancelled') AND completed_at < 100 ORDER BY id LIMIT 10", "jobs_completed_idx"],
  ["outbox table prune", "SELECT id FROM outbox_events WHERE created_at < 100 ORDER BY created_at, id LIMIT 10", "outbox_events_created_idx"],
  ["inbox delivery prune", "SELECT record_key FROM framework_inbox_records WHERE json_extract(record, '$.state') = 'processed' AND json_extract(record, '$.processedAt') < '2026-01-01T00:00:00.000Z' LIMIT 10", "framework_inbox_records_processed_idx"],
  ["outbox delivery prune", "SELECT record_key FROM framework_outbox_delivery_records WHERE json_extract(record, '$.state') = 'published' AND json_extract(record, '$.publishedAt') < '2026-01-01T00:00:00.000Z' LIMIT 10", "framework_outbox_delivery_records_published_idx"],
  ["job claim order", "SELECT id FROM jobs INDEXED BY jobs_claim_idx WHERE status IN ('pending', 'retrying', 'running') ORDER BY priority, run_at, id LIMIT 10", "jobs_claim_idx"],
  ["inbox due discovery", "SELECT record_key FROM framework_inbox_records INDEXED BY framework_inbox_records_due_idx WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled') AND COALESCE(json_extract(record, '$.nextAttemptAt'), '') <= '2026-01-01T00:00:00.000Z' ORDER BY COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key LIMIT 10", "framework_inbox_records_due_idx"],
  ["outbox due discovery", "SELECT record_key FROM framework_outbox_delivery_records INDEXED BY framework_outbox_delivery_records_due_idx WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled') AND COALESCE(json_extract(record, '$.nextAttemptAt'), '') <= '2026-01-01T00:00:00.000Z' ORDER BY COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key LIMIT 10", "framework_outbox_delivery_records_due_idx"],
  ["job list", "SELECT id FROM jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND id < 'z' ORDER BY id DESC LIMIT 11", "jobs_list_idx"],
  ["job list by status", "SELECT id FROM jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND status = 'failed' AND id < 'z' ORDER BY id DESC LIMIT 11", "jobs_list_status_idx"],
  ["workflow list by status", "SELECT id FROM framework_workflows WHERE status = 'failed' AND id > 'a' ORDER BY id LIMIT 11", "framework_workflows_status_id_idx"],
  ["workflow list by type", "SELECT id FROM framework_workflows WHERE workflow_type = 'order' AND id > 'a' ORDER BY id LIMIT 11", "framework_workflows_type_id_idx"],
  ["workflow instance prune", "SELECT id FROM framework_workflows WHERE status IN ('succeeded','failed','cancelled','compensation_failed') AND updated_at_ms < 100 ORDER BY updated_at_ms, id LIMIT 10", "framework_workflows_status_updated_idx"],
  ["temporal snapshot floors", "SELECT s.scope_id, s.revision FROM framework_temporal_snapshots s WHERE s.occurred_at_ms < 100 AND NOT EXISTS (SELECT 1 FROM framework_temporal_snapshots n WHERE n.scope_id = s.scope_id AND n.entity_type = s.entity_type AND n.entity_id = s.entity_id AND n.revision > s.revision AND n.occurred_at_ms < 100)", "framework_temporal_snapshots_occurred_idx"],
  ["sequence period prune", "SELECT scope_id FROM framework_sequences WHERE name = 'inv' AND period < '2026-03' LIMIT 10", "framework_sequences_name_period_idx"],
]

// "due discovery" and "job claim order" use INDEXED BY: SQLite then refuses to plan the query unless the partial index applies to it (an empty table has no statistics to steer the free choice).
describe("D1 retention and admin indexes (0014, 0015)", () => {
  let fixture: (D1Fixture & { cleanup(): Promise<void> }) | undefined
  beforeAll(async () => { fixture = await temporaryD1Fixture() })
  afterAll(async () => { await fixture?.close(); await fixture?.cleanup() })

  it.each(cases)("%s uses its index", async (_label, sql, index) => {
    const plan = ((await fixture!.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()).results as Record<string, unknown>[]).map((row) => String(row.detail)).join("\n")
    expect(plan).toContain(index)
  })
})
