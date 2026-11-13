-- Schedule failure backoff counts consecutive failures (0.4.0). failure_count is the number of failures in a row since the schedule
-- last advanced without failing: the schedule store increments it in the fenced write that records a failure (clamped at
-- 2147483647) and resets it to 0 on any other advance. The backoff after the n-th failure in a row is
-- min(maxDelayMs, initialDelayMs * 2^(n-1)). Existing rows start at 0, so a schedule failing at upgrade time restarts at the
-- initial delay. Required: the store refuses a column map without failureCount.
-- The schedules table belongs to the deployment (the fixture database has none; bootstrap skips the statement while it is missing).
-- SQLite cannot guard ADD COLUMN: apply the ALTER once (the fixture treats "duplicate column name" as already applied). Apply after
-- 0006: the second statement records the migration in the schema version table and is safe to re-run.
ALTER TABLE schedules ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0007_schedule_failure_count', CAST(unixepoch('subsec')*1000 AS INTEGER));
