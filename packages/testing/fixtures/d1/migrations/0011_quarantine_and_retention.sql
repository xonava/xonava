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
-- Closed signal receipts: the pending receipts of an instance that becomes terminal or is cancelled used to be kept forever. The store now closes
-- them in the same atomic batch as the transition: closed_at_ms is when, closed_reason is 'terminal' or 'cancelled'. A closed receipt is not
-- consumed (consumed_at_ms stays NULL), so the consumed receipts of an (instance, name) stay a prefix of its delivery order. The pending index
-- now excludes closed receipts (dropped and created again: SQLite cannot change a partial index), and two partial indexes serve the retention prune.
ALTER TABLE framework_workflow_signals ADD COLUMN closed_at_ms INTEGER;
ALTER TABLE framework_workflow_signals ADD COLUMN closed_reason TEXT;
DROP INDEX IF EXISTS framework_workflow_signals_pending_idx;
CREATE INDEX IF NOT EXISTS framework_workflow_signals_pending_idx ON framework_workflow_signals (instance_id, name, seq) WHERE consumed_at_ms IS NULL AND closed_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS framework_workflow_signals_closed_idx ON framework_workflow_signals (closed_at_ms) WHERE closed_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflow_signals_consumed_idx ON framework_workflow_signals (consumed_at_ms) WHERE consumed_at_ms IS NOT NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0011_quarantine_and_retention', CAST(unixepoch('subsec')*1000 AS INTEGER));
