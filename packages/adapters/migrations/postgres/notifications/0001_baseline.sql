-- Domain notifications. Notifications and each person's choices.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('notifications') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.framework_notification_preferences (
  scope_id text NOT NULL,
  tenant_id text,
  recipient_id text NOT NULL,
  type text NOT NULL,
  channel text NOT NULL,
  enabled integer NOT NULL,
  updated_at text NOT NULL,
  CONSTRAINT framework_notification_preferences_pkey PRIMARY KEY (scope_id, recipient_id, type, channel)
);
CREATE TABLE IF NOT EXISTS framework_test.framework_notifications (
  id text NOT NULL,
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
  expires_at text NOT NULL,
  CONSTRAINT framework_notifications_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS framework_notifications_dedupe_uq ON framework_test.framework_notifications (scope_id, recipient_id, type, dedupe_key);
CREATE INDEX IF NOT EXISTS framework_notifications_expiry_idx ON framework_test.framework_notifications (expires_at);
CREATE INDEX IF NOT EXISTS framework_notifications_folder_idx ON framework_test.framework_notifications (scope_id, recipient_id, folder, id);
CREATE INDEX IF NOT EXISTS framework_notifications_unread_idx ON framework_test.framework_notifications (scope_id, recipient_id, folder, unread, id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('notifications/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
