-- Indexes for the dispatch loops (0.9, docs/performance/audit-2026-12.md, "Dispatch loops"). Adding a secondary index builds in place; each adds one index
-- write to its table. MySQL cannot guard ADD KEY or ADD COLUMN: the fixture bootstrap applies this file only while `jobs_claim_idx` is missing.
-- The job claim reads the due jobs in `ORDER BY priority, run_at, id` and stops after `limit` rows. MySQL has no partial indexes, so `claimable` is a virtual
-- column that is 1 for the rows a claim can take (pending, retrying, running) and the index leads with it: the claim reads an index range of open jobs
-- in claim order, never the finished ones. The claim query tests `claimable = 1` explicitly.
ALTER TABLE jobs ADD COLUMN claimable TINYINT GENERATED ALWAYS AS (status IN ('pending', 'retrying', 'running')) VIRTUAL, ADD KEY jobs_claim_idx (claimable, priority, run_at, id);
-- Delivery discovery: `record_next_attempt_at` is a virtual column over the JSON `record` ('' when the record has none, so it sorts first); with `record_state`
-- (0015) the index serves "pending or retry_scheduled records, oldest due first" for the outbox and the inbox tables, which share this table.
ALTER TABLE atomic_records ADD COLUMN record_next_attempt_at VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(record, '$.nextAttemptAt')), '')) VIRTUAL, ADD KEY atomic_records_due_idx (record_state, record_next_attempt_at, record_key);
-- Apply after 0015: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0016_dispatch_indexes');
