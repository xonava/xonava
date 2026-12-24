-- 0.12: one trace (docs/spec/telemetry.md). The W3C trace context a job run or workflow step continues: nullable TEXT, observational
-- only (not part of the authority or of the idempotency fingerprint), and existing rows keep NULL.
-- Appending a nullable column is an INSTANT change on MySQL 8.0.12 and later (no table rebuild).
-- MySQL cannot guard ADD COLUMN: apply each ALTER once. Apply after 0023: the last statement records the migration.
ALTER TABLE jobs ADD COLUMN trace_context TEXT NULL;
-- Queue metrics read the jobs that wait, in the order they became due (collectQueueMetrics). Built online by InnoDB.
CREATE INDEX jobs_waiting_idx ON jobs (status, (COALESCE(next_attempt_at, run_at)));
ALTER TABLE workflows ADD COLUMN trace_context TEXT NULL;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0024_trace_context');
