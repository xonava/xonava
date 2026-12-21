-- Indexes for the periodic and admin queries (0.9, docs/performance/audit-2026-12.md, "Indexes and retention"). Every prune, the finalizer poll, the
-- admin lists and the workflow retention read a table by a column no index covered, so each batch scanned the table. All statements are
-- CREATE INDEX IF NOT EXISTS, so the file is safe to re-run. Each index adds one index write to its table; the retention ones serve
-- `prune` calls, so a deployment that never prunes a table can drop that table's index (the stores never require them).
-- `job_executions (job_id)`: the job prune deletes a batch of jobs' executions by job id and then sweeps the executions whose job is gone.
CREATE INDEX IF NOT EXISTS job_executions_job_idx ON framework_test.job_executions (job_id);
-- Retention prunes: audit by age; idempotency receipts by completion time (completed) and by creation time (abandoned in-progress); jobs by terminal time; outbox events by age.
CREATE INDEX IF NOT EXISTS audit_records_created_idx ON framework_test.audit_records (created_at);
CREATE INDEX IF NOT EXISTS idempotency_receipts_completed_idx ON framework_test.idempotency_receipts (completed_at) WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idempotency_receipts_abandoned_idx ON framework_test.idempotency_receipts (created_at) WHERE status = 'in-progress';
CREATE INDEX IF NOT EXISTS idempotency_receipts_finalizer_idx ON framework_test.idempotency_receipts (finalizer_claim_expires_at) WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_completed_idx ON framework_test.jobs (status, completed_at);
CREATE INDEX IF NOT EXISTS outbox_events_created_idx ON framework_test.outbox_events (created_at, id);
-- Delivery records: the prune reads `state` and one time field of the JSON record; the stores spell these expressions exactly as below.
CREATE INDEX IF NOT EXISTS inbox_records_processed_idx ON framework_test.inbox_records ((record->>'state'), (record->>'processedAt'));
CREATE INDEX IF NOT EXISTS outbox_delivery_records_published_idx ON framework_test.outbox_delivery_records ((record->>'state'), (record->>'publishedAt'));
-- Admin lists: jobs by requester scope and tenant (optionally status), newest id first; workflows by status or type in id order. `(status, updated_at)` serves the workflow retention prune.
CREATE INDEX IF NOT EXISTS jobs_list_idx ON framework_test.jobs (scope, tenant_id, id);
CREATE INDEX IF NOT EXISTS jobs_list_status_idx ON framework_test.jobs (scope, tenant_id, status, id);
CREATE INDEX IF NOT EXISTS workflows_status_id_idx ON framework_test.workflows (status, id);
CREATE INDEX IF NOT EXISTS workflows_type_id_idx ON framework_test.workflows (workflow_type, id);
CREATE INDEX IF NOT EXISTS workflows_status_updated_idx ON framework_test.workflows (status, updated_at);
-- History and counter retention: the temporal prune finds each resource's newest snapshot older than the cutoff; the sequence prune reads one sequence's closed periods.
CREATE INDEX IF NOT EXISTS temporal_snapshots_occurred_idx ON framework_test.temporal_snapshots (occurred_at);
CREATE INDEX IF NOT EXISTS sequences_name_period_idx ON framework_test.sequences (name, period);
-- Apply after 0012: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0013_indexes_and_retention') ON CONFLICT (migration_id) DO NOTHING;
