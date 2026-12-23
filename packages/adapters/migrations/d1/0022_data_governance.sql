-- 0.11: data governance. Legal holds: every delete statement of the framework reads this table, so it must exist.
CREATE TABLE IF NOT EXISTS framework_governance_holds (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('tenant','entity','resource','subject')), target_type TEXT, target_id TEXT, reason TEXT NOT NULL, placed_by TEXT NOT NULL, placed_at_ms INTEGER NOT NULL, released_at INTEGER, released_by TEXT, release_reason TEXT);
CREATE INDEX IF NOT EXISTS framework_governance_holds_active_idx ON framework_governance_holds (tenant_id, id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS framework_governance_holds_scope_idx ON framework_governance_holds (scope_id) WHERE released_at IS NULL;
-- Apply after 0018: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0022_data_governance', CAST(unixepoch('subsec')*1000 AS INTEGER));
