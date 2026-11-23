-- Quarantine and retention columns (0.4.5, docs/KNOWN-LIMITATIONS.md). One statement per line (D1 exec).
-- Schedule quarantine: a schedule row whose scope cannot be decoded used to make claimDueSchedules throw, so the other schedules of the
-- batch waited for their leases to expire. The store now sets such a row aside: quarantined_at (epoch milliseconds) is when,
-- quarantine_reason a code (never row content). A quarantined row is never claimed until an operator clears both columns
-- (`clearScheduleQuarantine`).
-- The schedules table belongs to the deployment (the fixture database has none until 0010; bootstrap skips a statement while its table is
-- missing). SQLite cannot guard ADD COLUMN: apply each ALTER once (the fixture treats "duplicate column name" as already applied).
-- Apply after 0010: the last statement records the migration in the schema version table.
ALTER TABLE schedules ADD COLUMN quarantined_at INTEGER;
ALTER TABLE schedules ADD COLUMN quarantine_reason TEXT;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0011_quarantine_and_retention', CAST(unixepoch('subsec')*1000 AS INTEGER));
