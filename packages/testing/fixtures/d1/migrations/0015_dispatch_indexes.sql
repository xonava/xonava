-- Indexes for the dispatch loops (0.9, docs/performance/audit-2026-12.md, "Dispatch loops"). One statement per line (D1 exec). All statements are CREATE INDEX
-- IF NOT EXISTS, so the file is safe to re-run. Each index adds one index write to its table, and D1 bills those writes.
-- The job claim reads the due jobs in `ORDER BY priority, run_at, id` and stops after `limit` rows. The index holds only the claimable rows, in that order; the claim query repeats the same `status IN (...)` term so SQLite uses it.
CREATE INDEX IF NOT EXISTS jobs_claim_idx ON jobs (priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
-- Delivery discovery: pending or retry_scheduled records, oldest due first ('' sorts first for a record with no nextAttemptAt).
CREATE INDEX IF NOT EXISTS framework_inbox_records_due_idx ON framework_inbox_records (COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key) WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled');
CREATE INDEX IF NOT EXISTS framework_outbox_delivery_records_due_idx ON framework_outbox_delivery_records (COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key) WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled');
-- Apply after 0014: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0015_dispatch_indexes', CAST(unixepoch('subsec')*1000 AS INTEGER));
