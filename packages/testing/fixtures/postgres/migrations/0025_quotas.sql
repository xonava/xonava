-- 0.15: quota counters and the receipts of their idempotency keys (docs/spec/quota.md). New tables only, safe to re-run. Times are epoch milliseconds.
CREATE TABLE IF NOT EXISTS framework_test.quota_windows (
  bucket text PRIMARY KEY,
  scope_id text NOT NULL,
  quota_key text NOT NULL,
  used bigint NOT NULL,
  reset_at_ms bigint NOT NULL,
  CONSTRAINT quota_windows_used_check CHECK (used >= 0)
);
CREATE INDEX IF NOT EXISTS quota_windows_reset_idx ON framework_test.quota_windows (reset_at_ms);
CREATE TABLE IF NOT EXISTS framework_test.quota_receipts (
  receipt_key text PRIMARY KEY,
  scope_id text NOT NULL,
  bucket text NOT NULL,
  amount bigint NOT NULL,
  quota_limit bigint NOT NULL,
  used bigint NOT NULL,
  reset_at_ms bigint NOT NULL,
  released integer NOT NULL
);
CREATE INDEX IF NOT EXISTS quota_receipts_reset_idx ON framework_test.quota_receipts (reset_at_ms);
-- Apply after 0024: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0025_quotas') ON CONFLICT (migration_id) DO NOTHING;
