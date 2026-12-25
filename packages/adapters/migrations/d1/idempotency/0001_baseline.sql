-- Domain idempotency. Receipts that make a repeated request answer once.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('idempotency', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS idempotency_assertions (scope TEXT, key TEXT, fingerprint TEXT, token TEXT, expected_affected_rows INTEGER, actual_affected_rows INTEGER, created_at_ms INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows));
CREATE TRIGGER IF NOT EXISTS idempotency_assertions_ownership_fence BEFORE INSERT ON idempotency_assertions WHEN NEW.expected_affected_rows IS NULL AND NOT EXISTS (SELECT 1 FROM idempotency_receipts WHERE scope = NEW.scope AND key = NEW.key AND fingerprint = NEW.fingerprint AND token = NEW.token AND status = 'in-progress') BEGIN SELECT RAISE(ABORT, 'idempotency ownership lost'); END;
CREATE INDEX IF NOT EXISTS idempotency_assertions_created_idx ON idempotency_assertions (created_at_ms);
CREATE TABLE IF NOT EXISTS idempotency_receipts (id TEXT PRIMARY KEY, scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL, result TEXT, resource_entity TEXT, resource_id TEXT, resource_version TEXT, pending_invalidations TEXT, finalizer_claim_owner TEXT, finalizer_claim_token TEXT, finalizer_claim_expires_at INTEGER, created_at INTEGER NOT NULL, completed_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS idempotency_receipts_scope_key_uq ON idempotency_receipts (scope, key);
CREATE INDEX IF NOT EXISTS idempotency_receipts_completed_idx ON idempotency_receipts (completed_at) WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idempotency_receipts_abandoned_idx ON idempotency_receipts (created_at) WHERE status = 'in-progress';
CREATE INDEX IF NOT EXISTS idempotency_receipts_finalizer_idx ON idempotency_receipts (finalizer_claim_expires_at) WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('idempotency/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
