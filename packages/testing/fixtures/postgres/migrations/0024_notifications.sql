-- 0.14: notifications and their preferences (docs/spec/notifications.md). New tables only, safe to re-run. Timestamps are ISO 8601 UTC text.
CREATE TABLE IF NOT EXISTS framework_test.framework_notifications (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  tenant_id text,
  recipient_id text NOT NULL,
  type text NOT NULL,
  payload_version integer NOT NULL,
  payload text NOT NULL,
  subject_type text,
  subject_id text,
  dedupe_key text NOT NULL,
  folder text NOT NULL,
  unread integer NOT NULL,
  created_at text NOT NULL,
  read_at text,
  expires_at text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS framework_notifications_dedupe_uq ON framework_test.framework_notifications (scope_id, recipient_id, type, dedupe_key);
CREATE INDEX IF NOT EXISTS framework_notifications_folder_idx ON framework_test.framework_notifications (scope_id, recipient_id, folder, id);
CREATE INDEX IF NOT EXISTS framework_notifications_unread_idx ON framework_test.framework_notifications (scope_id, recipient_id, folder, unread, id);
CREATE INDEX IF NOT EXISTS framework_notifications_expiry_idx ON framework_test.framework_notifications (expires_at);
CREATE TABLE IF NOT EXISTS framework_test.framework_notification_preferences (
  scope_id text NOT NULL,
  tenant_id text,
  recipient_id text NOT NULL,
  type text NOT NULL,
  channel text NOT NULL,
  enabled integer NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (scope_id, recipient_id, type, channel)
);
-- Apply after 0023: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0024_notifications') ON CONFLICT (migration_id) DO NOTHING;
