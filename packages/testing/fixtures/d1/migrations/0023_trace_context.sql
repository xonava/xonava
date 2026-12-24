-- 0.12: one trace (docs/spec/telemetry.md). The W3C trace context a job run or workflow step continues: nullable TEXT, observational
-- only (not part of the authority or of the idempotency fingerprint), and existing rows keep NULL.
-- SQLite cannot guard ADD COLUMN: apply each ALTER once. One statement per line (D1 exec). Apply after 0022.
ALTER TABLE framework_workflows ADD COLUMN trace_context TEXT;
ALTER TABLE jobs ADD COLUMN trace_context TEXT;
CREATE INDEX IF NOT EXISTS jobs_waiting_idx ON jobs (COALESCE(next_attempt_at, run_at)) WHERE status IN ('pending', 'retrying');
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0023_trace_context', CAST(unixepoch('subsec')*1000 AS INTEGER));
