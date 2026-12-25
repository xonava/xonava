-- 0.14: notifications and their preferences (docs/spec/notifications.md). New tables only, safe to re-run. Timestamps are ISO 8601 UTC text.
-- scope_id is an encoded scope, which is ASCII without spaces; as ascii it leaves room in the unique key for a whole dedupe_key.
CREATE TABLE IF NOT EXISTS framework_notifications (
  id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  scope_id VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tenant_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
  recipient_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  type VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  payload_version INT NOT NULL,
  payload TEXT NOT NULL,
  subject_type VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
  subject_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
  dedupe_key VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  folder VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  unread INT NOT NULL,
  created_at VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  read_at VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
  expires_at VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY framework_notifications_dedupe_uq (scope_id, recipient_id, type, dedupe_key),
  KEY framework_notifications_folder_idx (scope_id, recipient_id, folder, id),
  KEY framework_notifications_unread_idx (scope_id, recipient_id, folder, unread, id),
  KEY framework_notifications_expiry_idx (expires_at)
);
CREATE TABLE IF NOT EXISTS framework_notification_preferences (
  scope_id VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tenant_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
  recipient_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  type VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  channel VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  enabled INT NOT NULL,
  updated_at VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (scope_id, recipient_id, type, channel)
);
-- Apply after 0025: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0026_notifications');
