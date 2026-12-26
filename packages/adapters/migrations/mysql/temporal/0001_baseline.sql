-- Domain temporal. The history of records: revisions and snapshots.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('temporal');
CREATE TABLE IF NOT EXISTS `temporal_heads` (
  `scope_id` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `entity_type` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `entity_id` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `revision` bigint unsigned NOT NULL,
  `occurred_at` datetime(3) NOT NULL,
  `kind` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `scope_hash` binary(32) GENERATED ALWAYS AS (unhex(sha2(`scope_id`,256))) STORED NOT NULL,
  PRIMARY KEY (`scope_hash`,`entity_type`,`entity_id`),
  CONSTRAINT `temporal_heads_chk_1` CHECK ((`revision` > 0)),
  CONSTRAINT `temporal_heads_chk_2` CHECK ((`kind` in (_ascii'created',_ascii'updated',_ascii'deleted',_ascii'restored'))),
  CONSTRAINT `temporal_heads_chk_3` CHECK (((`revision` > 1) or (`kind` = _ascii'created')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS `temporal_revisions` (
  `scope_id` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `entity_type` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `entity_id` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `revision` bigint unsigned NOT NULL,
  `occurred_at` datetime(3) NOT NULL,
  `kind` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `state` json DEFAULT NULL,
  `entity_version` bigint unsigned DEFAULT NULL,
  `event_id` varchar(256) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `audit_id` varchar(256) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `scope_hash` binary(32) GENERATED ALWAYS AS (unhex(sha2(`scope_id`,256))) STORED NOT NULL,
  PRIMARY KEY (`scope_hash`,`entity_type`,`entity_id`,`revision`),
  KEY `temporal_revisions_time_idx` (`scope_hash`,`entity_type`,`entity_id`,`occurred_at`,`revision`),
  CONSTRAINT `temporal_revisions_chk_1` CHECK ((`kind` in (_ascii'created',_ascii'updated',_ascii'deleted',_ascii'restored'))),
  CONSTRAINT `temporal_revisions_chk_2` CHECK ((((`kind` = _ascii'deleted') and (`state` is null)) or ((`kind` <> _ascii'deleted') and (`state` is not null))))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS `temporal_snapshots` (
  `scope_id` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `entity_type` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `entity_id` varchar(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `revision` bigint unsigned NOT NULL,
  `occurred_at` datetime(3) NOT NULL,
  `state` json DEFAULT NULL,
  `scope_hash` binary(32) GENERATED ALWAYS AS (unhex(sha2(`scope_id`,256))) STORED NOT NULL,
  PRIMARY KEY (`scope_hash`,`entity_type`,`entity_id`,`revision`),
  KEY `temporal_snapshots_occurred_idx` (`occurred_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('temporal/0001_baseline');
