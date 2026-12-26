-- Domain leases. Leases: one holder at a time for a named resource.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('leases');
CREATE TABLE IF NOT EXISTS `leases` (
  `resource_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `lease` json DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '0',
  PRIMARY KEY (`resource_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('leases/0001_baseline');
