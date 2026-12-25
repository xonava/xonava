-- 0.15: quota counters and the receipts of their idempotency keys (docs/spec/quota.md). One statement per line; safe to re-run.
CREATE TABLE IF NOT EXISTS framework_quota_windows (bucket TEXT PRIMARY KEY, scope_id TEXT NOT NULL, quota_key TEXT NOT NULL, used INTEGER NOT NULL, reset_at_ms INTEGER NOT NULL, CONSTRAINT framework_quota_windows_used_check CHECK (used >= 0));
CREATE INDEX IF NOT EXISTS framework_quota_windows_reset_idx ON framework_quota_windows (reset_at_ms);
CREATE TABLE IF NOT EXISTS framework_quota_receipts (receipt_key TEXT PRIMARY KEY, scope_id TEXT NOT NULL, bucket TEXT NOT NULL, amount INTEGER NOT NULL, quota_limit INTEGER NOT NULL, used INTEGER NOT NULL, reset_at_ms INTEGER NOT NULL, released INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS framework_quota_receipts_reset_idx ON framework_quota_receipts (reset_at_ms);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0026_quotas', CAST(unixepoch('subsec')*1000 AS INTEGER));
