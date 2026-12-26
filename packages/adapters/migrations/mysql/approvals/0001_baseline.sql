-- Domain approvals. Proposals and the decisions on them.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('approvals');
CREATE TABLE IF NOT EXISTS `approval_proposals` (
  `id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `tenant_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `operation_key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `definition_version` int NOT NULL,
  `status` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `revision` int NOT NULL,
  `payload` mediumtext NOT NULL,
  `input_digest` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `proposer_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `proposer_authority` text NOT NULL,
  `resource_type` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `resource_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `resource_version` text NOT NULL,
  `required_approvals` int NOT NULL,
  `created_at_ms` bigint NOT NULL,
  `expires_at_ms` bigint NOT NULL,
  `closed_at_ms` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `approval_proposals_tenant_idx` (`tenant_id`,`created_at_ms`),
  KEY `approval_proposals_status_idx` (`tenant_id`,`status`,`created_at_ms`),
  KEY `approval_proposals_resource_idx` (`tenant_id`,`resource_type`,`resource_id`,`created_at_ms`),
  KEY `approval_proposals_closed_idx` (`status`,`closed_at_ms`),
  KEY `approval_proposals_expiry_idx` (`status`,`expires_at_ms`),
  CONSTRAINT `approval_proposals_required_chk` CHECK ((`required_approvals` between 1 and 10)),
  CONSTRAINT `approval_proposals_status_chk` CHECK (((`status` in (_utf8mb4'pending',_utf8mb4'approved',_utf8mb4'rejected',_utf8mb4'withdrawn',_utf8mb4'applied')) and ((`closed_at_ms` is null) = (`status` in (_utf8mb4'pending',_utf8mb4'approved')))))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS `approval_decisions` (
  `id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `tenant_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `approval_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `approver_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `approver` text NOT NULL,
  `decision` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `input_digest` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `reason` text,
  `decided_at_ms` bigint NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `approval_decisions_approver_uq` (`approval_id`,`approver_id`),
  CONSTRAINT `approval_decisions_approval_fk` FOREIGN KEY (`approval_id`) REFERENCES `approval_proposals` (`id`) ON DELETE CASCADE,
  CONSTRAINT `approval_decisions_decision_chk` CHECK ((`decision` in (_utf8mb4'approve',_utf8mb4'reject')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('approvals/0001_baseline');
