-- Domain events. The transactional outbox, its delivery records and the inbox of consumers.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('events');
CREATE TABLE IF NOT EXISTS `atomic_records` (
  `record_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `record` json DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '0',
  `record_state` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (json_unquote(json_extract(`record`,_utf8mb4'$.state'))) VIRTUAL,
  `record_published_at` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (json_unquote(json_extract(`record`,_utf8mb4'$.publishedAt'))) VIRTUAL,
  `record_processed_at` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (json_unquote(json_extract(`record`,_utf8mb4'$.processedAt'))) VIRTUAL,
  `record_next_attempt_at` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (coalesce(json_unquote(json_extract(`record`,_utf8mb4'$.nextAttemptAt')),_utf8mb4'')) VIRTUAL,
  PRIMARY KEY (`record_key`),
  KEY `atomic_records_published_idx` (`record_state`,`record_published_at`),
  KEY `atomic_records_processed_idx` (`record_state`,`record_processed_at`),
  KEY `atomic_records_due_idx` (`record_state`,`record_next_attempt_at`,`record_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS `outbox` (
  `id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `tenant_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `idempotency_scope` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `idempotency_key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `event_fingerprint` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `event_type` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `event_version` int NOT NULL,
  `aggregate_type` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `aggregate_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `payload` json NOT NULL,
  `occurred_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT (utc_timestamp(3)),
  `seal` varchar(70) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `seal_kid` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `sealed_provenance` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `outbox_scope_key_uq` (`idempotency_scope`,`idempotency_key`),
  KEY `outbox_created_idx` (`created_at`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('events/0001_baseline');
