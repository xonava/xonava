-- Domain idempotency. Receipts that make a repeated request answer once.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('idempotency');
CREATE TABLE IF NOT EXISTS `idempotency` (
  `id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `scope` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `fingerprint` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `token` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `status` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `result` json DEFAULT NULL,
  `resource_entity` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `resource_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `resource_version` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `pending_invalidations` json DEFAULT NULL,
  `finalizer_claim_owner` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `finalizer_claim_token` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `finalizer_claim_expires_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT (utc_timestamp(3)),
  `completed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`scope`,`key`),
  UNIQUE KEY `idempotency_id_uq` (`id`),
  KEY `idempotency_completed_idx` (`status`,`completed_at`),
  KEY `idempotency_abandoned_idx` (`status`,`created_at`),
  KEY `idempotency_finalizer_idx` (`status`,`finalizer_claim_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('idempotency/0001_baseline');
