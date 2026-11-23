-- Quarantine and retention columns (0.4.5, docs/KNOWN-LIMITATIONS.md).
-- Schedule quarantine: a schedule row whose scope cannot be decoded used to make claimDueSchedules throw, so the other schedules of the
-- batch waited for their leases to expire. The store now sets such a row aside: quarantined_at is when, quarantine_reason a code (never row
-- content). A quarantined row is never claimed until an operator clears both columns (`clearScheduleQuarantine`).
-- Appending a nullable column is an INSTANT change on MySQL 8.0.12 and later (no table rebuild).
-- MySQL cannot guard ADD COLUMN, so the fixture bootstrap applies each ALTER only while its column is missing.
-- Apply after 0011: the last statement records the migration in the schema version table.
ALTER TABLE schedules ADD COLUMN quarantined_at DATETIME(3) NULL;
ALTER TABLE schedules ADD COLUMN quarantine_reason VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL;
-- Closed signal receipts: the pending receipts of an instance that becomes terminal or is cancelled used to be kept forever. The store now closes
-- them in the same transaction as the transition: closed_at is when, closed_reason is 'terminal' or 'cancelled'. A closed receipt is not consumed
-- (consumed_at stays NULL), so the consumed receipts of an (instance, name) stay a prefix of its delivery order. The pending key gains closed_at
-- (between consumed_at and seq, the order the store's locking reads use), and two keys serve the retention prune. Swapping the key rebuilds that
-- index (the table is a receipt table, small next to the instance table; plan the window).
ALTER TABLE workflow_signals ADD COLUMN closed_at DATETIME(3) NULL;
ALTER TABLE workflow_signals ADD COLUMN closed_reason VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL;
ALTER TABLE workflow_signals DROP KEY workflow_signals_pending_idx, ADD KEY workflow_signals_pending_idx (instance_id, name, consumed_at, closed_at, seq);
ALTER TABLE workflow_signals ADD KEY workflow_signals_closed_idx (closed_at);
ALTER TABLE workflow_signals ADD KEY workflow_signals_consumed_idx (consumed_at);
-- Outbox table created_at: the MySQL outbox table had no created_at, so the outbox table retention (which ages rows by it) could not target the shipped
-- table. The column is NOT NULL with the default (UTC_TIMESTAMP(3)), so every new row gets its insert time without the sink writing it (needs
-- MySQL 8.0.13 or later, like 0011). Existing rows are backfilled once with the earlier of their occurred_at (the event time, a lower bound of
-- when the row was written) and now, so a backlog is old enough to prune as soon as its event is published; retention still deletes only rows whose event the
-- delivery store reports published. The backfill runs only in the call that adds the column (the fixture applies it with it): apply this file once.
ALTER TABLE outbox ADD COLUMN created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3));
UPDATE outbox SET created_at = LEAST(occurred_at, UTC_TIMESTAMP(3));
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0012_quarantine_and_retention');
