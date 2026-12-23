-- 0.11: an optional human reason on audit records (nullable; earlier rows keep NULL and their seals).
-- MySQL cannot guard ADD COLUMN: the fixture bootstrap applies this file only while the column is missing.
ALTER TABLE audit ADD COLUMN reason TEXT NULL;
-- Apply after 0018: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0019_audit_reason');
