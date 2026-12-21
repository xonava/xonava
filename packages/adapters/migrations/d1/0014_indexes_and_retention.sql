-- Indexes for the periodic and admin queries (0.9, docs/performance/audit-2026-12.md, "Indexes and retention"). One statement per line (D1 exec).
-- Every prune, the finalizer poll, the admin lists and the workflow retention read a table by a column no index covered, and D1 bills every row a
-- scan reads. All statements are CREATE INDEX IF NOT EXISTS, so the file is safe to re-run. Each index adds one index write to its table; the
-- retention ones serve `prune` calls, so a deployment that never prunes a table can drop that table's index (the stores never require them).
CREATE INDEX IF NOT EXISTS framework_workflows_status_id_idx ON framework_workflows (status, id);
CREATE INDEX IF NOT EXISTS framework_workflows_type_id_idx ON framework_workflows (workflow_type, id);
CREATE INDEX IF NOT EXISTS framework_workflows_status_updated_idx ON framework_workflows (status, updated_at_ms);
CREATE INDEX IF NOT EXISTS framework_inbox_records_processed_idx ON framework_inbox_records (json_extract(record, '$.state'), json_extract(record, '$.processedAt'));
CREATE INDEX IF NOT EXISTS framework_outbox_delivery_records_published_idx ON framework_outbox_delivery_records (json_extract(record, '$.state'), json_extract(record, '$.publishedAt'));
CREATE INDEX IF NOT EXISTS job_executions_job_idx ON job_executions (job_id);
CREATE INDEX IF NOT EXISTS audit_records_created_idx ON audit_records (created_at);
CREATE INDEX IF NOT EXISTS idempotency_receipts_completed_idx ON idempotency_receipts (completed_at) WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idempotency_receipts_abandoned_idx ON idempotency_receipts (created_at) WHERE status = 'in-progress';
CREATE INDEX IF NOT EXISTS idempotency_receipts_finalizer_idx ON idempotency_receipts (finalizer_claim_expires_at) WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL;
CREATE INDEX IF NOT EXISTS idempotency_assertions_created_idx ON idempotency_assertions (created_at_ms);
CREATE INDEX IF NOT EXISTS jobs_completed_idx ON jobs (status, completed_at);
CREATE INDEX IF NOT EXISTS jobs_list_idx ON jobs (scope, tenant_id, id);
CREATE INDEX IF NOT EXISTS jobs_list_status_idx ON jobs (scope, tenant_id, status, id);
CREATE INDEX IF NOT EXISTS outbox_events_created_idx ON outbox_events (created_at, id);
CREATE INDEX IF NOT EXISTS framework_temporal_snapshots_occurred_idx ON framework_temporal_snapshots (occurred_at_ms);
CREATE INDEX IF NOT EXISTS framework_sequences_name_period_idx ON framework_sequences (name, period);
-- Apply after 0013: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0014_indexes_and_retention', CAST(unixepoch('subsec')*1000 AS INTEGER));
