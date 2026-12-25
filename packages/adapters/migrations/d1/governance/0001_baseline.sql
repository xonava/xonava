-- Domain governance. Erasure and export requests, and the keys of a subject's encrypted fields.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('governance', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_governance_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, reason TEXT NOT NULL, requested_by TEXT NOT NULL, progress TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, expires_at INTEGER);
CREATE INDEX IF NOT EXISTS framework_governance_requests_subject_idx ON framework_governance_requests (tenant_id, subject_type, subject_id);
CREATE TABLE IF NOT EXISTS framework_governance_subject_keys (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, wrapped_by TEXT, wrapped TEXT, PRIMARY KEY (tenant_id, subject_type, subject_id));
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('governance/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
