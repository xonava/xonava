-- 0.11: data governance. Legal holds: every delete statement of the framework reads this table, so it must exist.
CREATE TABLE IF NOT EXISTS framework_governance_holds (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('tenant','entity','resource','subject')), target_type TEXT, target_id TEXT, reason TEXT NOT NULL, placed_by TEXT NOT NULL, placed_at_ms INTEGER NOT NULL, released_at INTEGER, released_by TEXT, release_reason TEXT);
CREATE INDEX IF NOT EXISTS framework_governance_holds_active_idx ON framework_governance_holds (tenant_id, id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS framework_governance_holds_scope_idx ON framework_governance_holds (scope_id) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS framework_governance_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, reason TEXT NOT NULL, requested_by TEXT NOT NULL, progress TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, expires_at INTEGER);
CREATE INDEX IF NOT EXISTS framework_governance_requests_subject_idx ON framework_governance_requests (tenant_id, subject_type, subject_id);
CREATE TABLE IF NOT EXISTS framework_governance_subject_keys (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, wrapped_by TEXT, wrapped TEXT, PRIMARY KEY (tenant_id, subject_type, subject_id));
-- Apply after 0018: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0022_data_governance', CAST(unixepoch('subsec')*1000 AS INTEGER));
