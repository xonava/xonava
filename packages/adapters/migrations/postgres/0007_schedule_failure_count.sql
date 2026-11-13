-- Schedule failure backoff counts consecutive failures (0.4.0). failure_count is the number of failures in a row since the
-- schedule last advanced without failing: the schedule store increments it in the fenced write that records a failure (clamped
-- at 2147483647) and resets it to 0 on any other advance. The backoff after the n-th failure in a row is
-- min(maxDelayMs, initialDelayMs * 2^(n-1)). Existing rows start at 0, so a schedule failing at upgrade time restarts at the
-- initial delay. Required: the store refuses a column map without failureCount.
-- ADD COLUMN with a constant default does not rewrite the table on PostgreSQL 11 and later, and IF NOT EXISTS makes it safe to re-run.
-- The schedules table belongs to the deployment (the fixture schema has none), hence the existence guard. Apply after 0006: the
-- migration records itself in the schema version table.
DO $migration$
BEGIN
  IF to_regclass('framework_test.schedules') IS NOT NULL THEN
    ALTER TABLE framework_test.schedules ADD COLUMN IF NOT EXISTS failure_count integer NOT NULL DEFAULT 0;
  END IF;
END
$migration$;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0007_schedule_failure_count') ON CONFLICT (migration_id) DO NOTHING;
