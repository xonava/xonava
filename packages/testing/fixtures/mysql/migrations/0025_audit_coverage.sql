-- 0.12: audit coverage (docs/spec/audit-chain.md). Both parts are opt-in. MySQL cannot guard ADD COLUMN: apply the ALTER once.
-- One row per audit chain: writers that link in their own transaction and the chainer take turns on it (`audit.link: "transaction"`).
CREATE TABLE IF NOT EXISTS audit_chain_heads (scope VARCHAR(110) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY, seq BIGINT NOT NULL, mac VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL) ENGINE=InnoDB;
-- Sealed outbox rows. Null on a row written without a sealer.
ALTER TABLE outbox ADD COLUMN seal VARCHAR(70) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, ADD COLUMN seal_kid VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, ADD COLUMN sealed_provenance JSON NULL;
-- Apply after 0023: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0025_audit_coverage');
