-- Framework schema version (docs/KNOWN-LIMITATIONS.md, "Apply the migrations first"). One row per applied reference migration,
-- keyed by the file name without `.sql`. Apply this file after 0001 to 0006: it records them, and itself, as applied.
-- Every later reference migration inserts its own row. assertMySqlFrameworkSchemaVersion (@xonava/adapters/drizzle-mysql) reads the
-- table and names the migrations that are missing. Safe to re-run: the table is created IF NOT EXISTS and INSERT IGNORE keeps recorded rows.
CREATE TABLE IF NOT EXISTS xonava_schema_version (migration_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY, applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0001_framework'), ('0002_workflow_signal_buffering'), ('0003_schedule_next_run_nullable'), ('0004_job_partition_head_index'), ('0005_job_scope_key'), ('0006_byte_exact_identifiers'), ('0007_schema_version');
