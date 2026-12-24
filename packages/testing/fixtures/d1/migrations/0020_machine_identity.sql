-- 0.11: service accounts and scoped API keys (docs/spec/machine-identity.md). One statement per line (D1 exec). Times are epoch milliseconds.
CREATE TABLE IF NOT EXISTS service_accounts (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, attributes TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL, CONSTRAINT service_accounts_status_check CHECK (status IN ('active','disabled')));
CREATE INDEX IF NOT EXISTS service_accounts_scope_idx ON service_accounts (scope_id, id);
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, account_id TEXT NOT NULL, secret_hash TEXT NOT NULL, last_four TEXT NOT NULL, scopes TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT, last_used_at INTEGER, successor_key_id TEXT, revision INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS api_keys_account_idx ON api_keys (scope_id, account_id, id);
CREATE INDEX IF NOT EXISTS api_keys_expires_idx ON api_keys (expires_at);
CREATE INDEX IF NOT EXISTS api_keys_revoked_idx ON api_keys (revoked_at);
CREATE TABLE IF NOT EXISTS machine_identity_claims (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, target_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS machine_identity_claims_target_idx ON machine_identity_claims (target_id);
-- Apply after 0019: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0020_machine_identity', CAST(unixepoch('subsec')*1000 AS INTEGER));
