-- 0.11: an optional human reason on audit records (nullable; earlier rows keep NULL and their seals).
ALTER TABLE framework_test.audit_records ADD COLUMN IF NOT EXISTS reason text;
-- Apply after 0016: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0017_audit_reason') ON CONFLICT (migration_id) DO NOTHING;
