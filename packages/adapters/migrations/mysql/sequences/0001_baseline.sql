-- Domain sequences. Gapless numbering, for example of invoices.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('sequences');
CREATE TABLE IF NOT EXISTS `sequences` (
  `scope_id` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `name` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `period` varchar(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `value` bigint unsigned NOT NULL,
  `scope_hash` binary(32) GENERATED ALWAYS AS (unhex(sha2(`scope_id`,256))) STORED NOT NULL,
  PRIMARY KEY (`scope_hash`,`name`,`period`),
  KEY `sequences_name_period_idx` (`name`,`period`),
  CONSTRAINT `sequences_chk_1` CHECK ((`value` > 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('sequences/0001_baseline');
