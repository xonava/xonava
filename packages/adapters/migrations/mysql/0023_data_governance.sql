-- 0.11: data governance. Legal holds: every delete statement of the framework reads these tables, so they must exist.
CREATE TABLE IF NOT EXISTS governance_holds (id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL, tenant_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL, scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL, kind VARCHAR(16) NOT NULL, target_type VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, target_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, reason TEXT NOT NULL, placed_by VARCHAR(255) NOT NULL, placed_at DATETIME(3) NOT NULL, released_at DATETIME(3) NULL, released_by VARCHAR(255) NULL, release_reason TEXT NULL, PRIMARY KEY (id), KEY governance_holds_active_idx (released_at, tenant_id, id)) ENGINE=InnoDB;
-- One row. A delete shares it and placing a hold locks it, so a hold waits for the deletes already running.
CREATE TABLE IF NOT EXISTS governance_gate (id INT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB;
INSERT IGNORE INTO governance_gate (id) VALUES (1);
-- Apply after 0019: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0023_data_governance');
