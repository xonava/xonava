-- Domain cache. Tag generations: the shared counters that retire cached answers.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('cache');
CREATE TABLE IF NOT EXISTS `cache_generations` (
  `scope` varchar(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `generation` bigint NOT NULL,
  PRIMARY KEY (`scope`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('cache/0001_baseline');
