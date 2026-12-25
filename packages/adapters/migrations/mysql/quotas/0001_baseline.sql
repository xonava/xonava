-- Domain quotas. Quota counters per window, and the receipts that make a retry count once.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('quotas');
CREATE TABLE IF NOT EXISTS quota_windows (
  bucket CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  quota_key VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  used BIGINT NOT NULL,
  reset_at_ms BIGINT NOT NULL,
  PRIMARY KEY (bucket),
  KEY quota_windows_reset_idx (reset_at_ms),
  CHECK (used >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS quota_receipts (
  receipt_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  bucket CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  amount BIGINT NOT NULL,
  quota_limit BIGINT NOT NULL,
  used BIGINT NOT NULL,
  reset_at_ms BIGINT NOT NULL,
  released INT NOT NULL,
  PRIMARY KEY (receipt_key),
  KEY quota_receipts_reset_idx (reset_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('quotas/0001_baseline');
