-- Domain legal-holds. Legal holds. Every delete of a framework store reads them, so the domains with a delete depend on this one.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('legal-holds', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_governance_holds (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('tenant','entity','resource','subject')), target_type TEXT, target_id TEXT, reason TEXT NOT NULL, placed_by TEXT NOT NULL, placed_at_ms INTEGER NOT NULL, released_at INTEGER, released_by TEXT, release_reason TEXT);
CREATE INDEX IF NOT EXISTS framework_governance_holds_active_idx ON framework_governance_holds (tenant_id, id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS framework_governance_holds_scope_idx ON framework_governance_holds (scope_id) WHERE released_at IS NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('legal-holds/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
