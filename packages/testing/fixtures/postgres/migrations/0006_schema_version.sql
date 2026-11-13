-- Framework schema version (docs/KNOWN-LIMITATIONS.md, "Apply the migrations first"). One row per applied reference migration,
-- keyed by the file name without `.sql`. Apply this file after 0001 to 0005: it records them, and itself, as applied.
-- Every later reference migration inserts its own row. assertPgFrameworkSchemaVersion (@xonava/adapters/drizzle-pg) reads the
-- table and names the migrations that are missing. Safe to re-run: the table is created IF NOT EXISTS and recorded rows are kept.
CREATE TABLE IF NOT EXISTS framework_test.xonava_schema_version (migration_id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0001_framework'), ('0002_workflow_signal_buffering'), ('0003_job_partition_head_index'), ('0004_lease_records'), ('0005_job_scope_key'), ('0006_schema_version') ON CONFLICT (migration_id) DO NOTHING;
