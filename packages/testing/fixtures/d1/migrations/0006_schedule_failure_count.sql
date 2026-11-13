-- Schedule failure backoff counts consecutive failures. failure_count is the number of failures in a row since the schedule
-- last advanced without failing: the schedule store increments it in the fenced write that records a failure (clamped at
-- 2147483647) and resets it to 0 on any other advance. The backoff after the n-th failure in a row is
-- min(maxDelayMs, initialDelayMs * 2^(n-1)). Existing rows start at 0, so a schedule failing at upgrade time restarts at the
-- initial delay. Required: the store refuses a column map without failureCount.
-- The schedules table belongs to the deployment (the fixture database has none; bootstrap skips the statement while it is missing).
-- SQLite cannot guard ADD COLUMN: apply this file once (the fixture treats "duplicate column name" as already applied).
ALTER TABLE schedules ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
