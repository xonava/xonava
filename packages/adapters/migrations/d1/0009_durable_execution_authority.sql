-- Durable execution authority (0.4.3, docs/spec/authority.md, "Durable execution authority"). Jobs, workflow instances and schedules
-- carry the authority they run under: one versioned, canonical-JSON document (`framework.execution-authority`, version 1) holding
-- the identity provenance, scope, causation, basis, issue time, revalidation policy and definition version. The column is TEXT so
-- the canonical bytes are stored exactly; it is nullable, and existing rows keep NULL. A worker never claims a NULL row; backfill the column before upgrading to 0.5.0,
-- which removed the 0.4 `legacyAuthority` opt-in.
-- The jobs and schedules tables belong to the deployment (the fixture database has none; bootstrap skips a statement while its table is
-- missing). SQLite cannot guard ADD COLUMN: apply each ALTER once (the fixture treats "duplicate column name" as already applied).
-- One statement per line (D1 exec). Apply after 0008: the last statement records the migration in the schema version table.
ALTER TABLE framework_workflows ADD COLUMN authority TEXT;
ALTER TABLE jobs ADD COLUMN authority TEXT;
ALTER TABLE schedules ADD COLUMN authority TEXT;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0009_durable_execution_authority', CAST(unixepoch('subsec')*1000 AS INTEGER));
