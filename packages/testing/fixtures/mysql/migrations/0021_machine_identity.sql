-- 0.11: service accounts and scoped API keys (docs/spec/machine-identity.md). New tables only; identifiers compare byte for byte.
CREATE TABLE IF NOT EXISTS service_accounts (
  id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  scope_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  name VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  status VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  owner VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  attributes JSON NOT NULL,
  created_by VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  revision INT NOT NULL,
  PRIMARY KEY (id),
  KEY service_accounts_scope_idx (scope_id, id),
  CONSTRAINT service_accounts_status_check CHECK (status IN ('active','disabled'))
);
CREATE TABLE IF NOT EXISTS api_keys (
  id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  scope_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  account_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  secret_hash VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  last_four VARCHAR(4) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  scopes JSON NOT NULL,
  created_by VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  revoked_by VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL,
  last_used_at DATETIME(3) NULL,
  successor_key_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL,
  revision INT NOT NULL,
  PRIMARY KEY (id),
  KEY api_keys_account_idx (scope_id, account_id, id),
  KEY api_keys_expires_idx (expires_at),
  KEY api_keys_revoked_idx (revoked_at)
);
CREATE TABLE IF NOT EXISTS machine_identity_claims (
  id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  fingerprint VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  target_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (id),
  KEY machine_identity_claims_target_idx (target_id)
);
-- Apply after 0019: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0021_machine_identity');
