-- Domain base. The table that records which domains and migrations this database holds. Always applied first.
CREATE TABLE IF NOT EXISTS `xonava_schema_version` (
  `migration_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `applied_at` datetime(3) NOT NULL DEFAULT (utc_timestamp(3)),
  PRIMARY KEY (`migration_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('base');
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('base/0001_baseline');
