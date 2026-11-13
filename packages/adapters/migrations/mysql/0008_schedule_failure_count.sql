-- Schedule failure backoff counts consecutive failures (0.4.0). failure_count is the number of failures in a row since the
-- schedule last advanced without failing: the schedule store increments it in the fenced write that records a failure (clamped
-- at 2147483647) and resets it to 0 on any other advance. The backoff after the n-th failure in a row is
-- min(maxDelayMs, initialDelayMs * 2^(n-1)). Existing rows start at 0, so a schedule failing at upgrade time restarts at the
-- initial delay. Required: the store reads and writes failure_count.
-- Appending a column with a default is an INSTANT change on MySQL 8.0.12 and later (no table rebuild).
-- MySQL cannot guard ADD COLUMN, so the fixture bootstrap applies this file only while schedules.failure_count is missing.
-- Apply after 0007: the second statement records the migration in the schema version table.
ALTER TABLE schedules ADD COLUMN failure_count INT NOT NULL DEFAULT 0;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0008_schedule_failure_count');
