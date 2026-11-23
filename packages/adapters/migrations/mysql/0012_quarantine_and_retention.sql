-- Quarantine and retention columns (0.4.5, docs/KNOWN-LIMITATIONS.md).
-- Schedule quarantine: a schedule row whose scope cannot be decoded used to make claimDueSchedules throw, so the other schedules of the
-- batch waited for their leases to expire. The store now sets such a row aside: quarantined_at is when, quarantine_reason a code (never row
-- content). A quarantined row is never claimed until an operator clears both columns (`clearScheduleQuarantine`).
-- Appending a nullable column is an INSTANT change on MySQL 8.0.12 and later (no table rebuild).
-- MySQL cannot guard ADD COLUMN, so the fixture bootstrap applies each ALTER only while its column is missing.
-- Apply after 0011: the last statement records the migration in the schema version table.
ALTER TABLE schedules ADD COLUMN quarantined_at DATETIME(3) NULL;
ALTER TABLE schedules ADD COLUMN quarantine_reason VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0012_quarantine_and_retention');
