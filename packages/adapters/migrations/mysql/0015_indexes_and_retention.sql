-- Indexes for the periodic and admin queries (0.9, docs/performance/audit-2026-12.md, "Indexes and retention"). Every prune, the finalizer poll, the
-- admin lists, the workflow claim and the workflow retention read a table by a column no index covered, so each batch scanned the table (and,
-- on InnoDB, locked what it scanned). Adding a secondary index builds in place; each adds one index write to its table, and the retention ones
-- serve `prune` calls, so a deployment that never prunes a table can drop that table's index (the stores never require them).
-- MySQL cannot guard ADD KEY or ADD COLUMN: the fixture bootstrap applies this file only while `job_executions_job_idx` is missing.
-- `workflows_due_idx` is the index PostgreSQL and D1 already have: the claim query filters by status and wake time and orders by update time.
-- Delivery records: `record_state`, `record_published_at` and `record_processed_at` are virtual columns over the JSON `record`, so the prune reads an index instead of
-- evaluating JSON_EXTRACT per row. Their collation matches JSON_UNQUOTE, which the prune used before, so the comparisons are unchanged.
ALTER TABLE job_executions ADD KEY job_executions_job_idx (job_id);
ALTER TABLE audit ADD KEY audit_created_idx (created_at);
ALTER TABLE idempotency ADD KEY idempotency_completed_idx (status, completed_at), ADD KEY idempotency_abandoned_idx (status, created_at), ADD KEY idempotency_finalizer_idx (status, finalizer_claim_expires_at);
ALTER TABLE outbox ADD KEY outbox_created_idx (created_at, id);
ALTER TABLE jobs ADD KEY jobs_completed_idx (status, completed_at), ADD KEY jobs_list_idx (scope, tenant_id, id), ADD KEY jobs_list_status_idx (scope, tenant_id, status, id);
ALTER TABLE workflows ADD KEY workflows_due_idx (status, wake_at, lease_expires_at, updated_at), ADD KEY workflows_status_id_idx (status, id), ADD KEY workflows_type_id_idx (workflow_type, id), ADD KEY workflows_status_updated_idx (status, updated_at);
ALTER TABLE atomic_records ADD COLUMN record_state VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(record, '$.state'))) VIRTUAL, ADD COLUMN record_published_at VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(record, '$.publishedAt'))) VIRTUAL, ADD COLUMN record_processed_at VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(record, '$.processedAt'))) VIRTUAL, ADD KEY atomic_records_published_idx (record_state, record_published_at), ADD KEY atomic_records_processed_idx (record_state, record_processed_at);
ALTER TABLE temporal_snapshots ADD KEY temporal_snapshots_occurred_idx (occurred_at);
ALTER TABLE sequences ADD KEY sequences_name_period_idx (name, period);
-- Apply after 0014: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0015_indexes_and_retention');
