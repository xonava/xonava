-- Indexes for the dispatch loops (0.9, docs/performance/audit-2026-12.md, "Dispatch loops"). All statements are CREATE INDEX IF NOT EXISTS, so the file is
-- safe to re-run. Each index adds one index write to its table. On a large table create them with CREATE INDEX CONCURRENTLY first (outside a transaction),
-- then apply this file: the IF NOT EXISTS statements are then no-ops.
-- The job claim reads the due jobs in `ORDER BY priority, run_at, id` and stops after `limit` rows. The index holds only the rows that can be claimed
-- (finished jobs are left out) in exactly that order, so the claim reads an index range instead of sorting the backlog.
CREATE INDEX IF NOT EXISTS jobs_claim_idx ON framework_test.jobs (priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
-- Delivery discovery: the records a relay can send now (pending, or retry_scheduled whose next attempt has come), oldest due first. A record with no
-- `nextAttemptAt` sorts first (the empty string). Delivered and dead-lettered records are not in the index; the stores spell these expressions exactly as below.
CREATE INDEX IF NOT EXISTS inbox_records_due_idx ON framework_test.inbox_records ((COALESCE(record->>'nextAttemptAt', '')), record_key) WHERE record->>'state' IN ('pending', 'retry_scheduled');
CREATE INDEX IF NOT EXISTS outbox_delivery_records_due_idx ON framework_test.outbox_delivery_records ((COALESCE(record->>'nextAttemptAt', '')), record_key) WHERE record->>'state' IN ('pending', 'retry_scheduled');
-- Apply after 0013: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0014_dispatch_indexes') ON CONFLICT (migration_id) DO NOTHING;
