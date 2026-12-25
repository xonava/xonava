-- Domain audit. The audit trail and its tamper-evident chain.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('audit', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS audit_chain_markers (scope TEXT NOT NULL, through_seq INTEGER NOT NULL, through_mac TEXT NOT NULL, at_ms INTEGER NOT NULL, kid TEXT NOT NULL, mac TEXT NOT NULL, CONSTRAINT audit_chain_markers_pkey PRIMARY KEY (scope, through_seq));
CREATE TABLE IF NOT EXISTS audit_records (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, tenant_id TEXT, action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, actor_id TEXT NOT NULL, actor_type TEXT NOT NULL, old_value TEXT, new_value TEXT, metadata TEXT, seal TEXT, seal_kid TEXT, field_digests TEXT, erased TEXT, chain_scope TEXT, chain_seq INTEGER, chain_prev TEXT, chain_mac TEXT, chain_kid TEXT, reason TEXT);
CREATE INDEX IF NOT EXISTS audit_records_created_idx ON audit_records (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS audit_records_chain_uq ON audit_records (chain_scope, chain_seq);
CREATE INDEX IF NOT EXISTS audit_records_pending_idx ON audit_records (created_at, id) WHERE seal IS NOT NULL AND chain_seq IS NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('audit/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
