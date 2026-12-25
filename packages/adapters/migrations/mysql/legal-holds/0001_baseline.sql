-- Domain legal-holds. Legal holds. Every delete of a framework store reads them, so the domains with a delete depend on this one.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('legal-holds');
CREATE TABLE IF NOT EXISTS `governance_gate` (
  `id` int NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS `governance_holds` (
  `id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `tenant_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `scope_id` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `kind` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `target_type` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `target_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `reason` text NOT NULL,
  `placed_by` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `placed_at` datetime(3) NOT NULL,
  `released_at` datetime(3) DEFAULT NULL,
  `released_by` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  `release_reason` text,
  PRIMARY KEY (`id`),
  KEY `governance_holds_active_idx` (`released_at`,`tenant_id`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO governance_gate (id) VALUES (1);
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('legal-holds/0001_baseline');
