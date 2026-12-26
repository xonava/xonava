-- Domain base. The table that records which domains and migrations this database holds, and the guard rows every atomic batch writes. Always applied first.
CREATE TABLE IF NOT EXISTS xonava_schema_version (migration_id TEXT PRIMARY KEY NOT NULL, applied_at_ms INTEGER NOT NULL);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('base', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS idempotency_assertions (scope TEXT, key TEXT, fingerprint TEXT, token TEXT, expected_affected_rows INTEGER, actual_affected_rows INTEGER, created_at_ms INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows));
CREATE INDEX IF NOT EXISTS idempotency_assertions_created_idx ON idempotency_assertions (created_at_ms);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('base/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
