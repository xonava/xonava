-- 0.11: webhook endpoints and deliveries (docs/spec/webhooks.md). New tables only, safe to re-run. Timestamps are ISO 8601 UTC text.
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  tenant_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  url TEXT NOT NULL,
  description TEXT NOT NULL,
  event_types TEXT NOT NULL,
  status VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  status_reason TEXT,
  secrets TEXT NOT NULL,
  consecutive_failures INT NOT NULL DEFAULT 0,
  version INT NOT NULL,
  created_at VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  updated_at VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (id),
  KEY webhook_endpoints_tenant_idx (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  tenant_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  endpoint_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  event_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  event_type VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  body MEDIUMTEXT NOT NULL,
  status VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  attempts INT NOT NULL,
  generation INT NOT NULL,
  history TEXT NOT NULL,
  created_at VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  updated_at VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY webhook_deliveries_event_uq (endpoint_id, event_id),
  KEY webhook_deliveries_endpoint_idx (tenant_id, endpoint_id, id),
  KEY webhook_deliveries_prune_idx (status, updated_at)
);
-- Apply after 0019: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0022_webhooks');
