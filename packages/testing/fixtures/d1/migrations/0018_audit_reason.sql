-- 0.11: an optional human reason on audit records (nullable; earlier rows keep NULL and their seals).
-- D1 cannot guard ADD COLUMN: apply this file once.
ALTER TABLE audit_records ADD COLUMN reason TEXT;
-- Apply after 0017: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0018_audit_reason', CAST(unixepoch('subsec')*1000 AS INTEGER));
