-- Durable execution authority (0.4.3, docs/spec/authority.md, "Durable execution authority"). Jobs, workflow instances and schedules
-- carry the authority they run under: one versioned, canonical-JSON document (`framework.execution-authority`, version 1) holding
-- the identity provenance, scope, causation, basis, issue time, revalidation policy and definition version. The column is text so
-- the canonical bytes are stored exactly; it is nullable, and existing rows keep NULL. A worker never claims a NULL row; backfill the column before upgrading to 0.5.0,
-- which removed the 0.4 `legacyAuthority` opt-in.
-- ADD COLUMN IF NOT EXISTS (nullable, no default) is a catalog-only change on PostgreSQL and is safe to re-run.
-- The jobs and schedules tables belong to the deployment (the fixture schema has none), hence the existence guards; map the
-- column as `authority` in the job and schedule stores' column maps. The workflows table is a framework table. Apply after 0008:
-- the migration records itself in the schema version table.
DO $migration$
BEGIN
  IF to_regclass('framework_test.jobs') IS NOT NULL THEN
    ALTER TABLE framework_test.jobs ADD COLUMN IF NOT EXISTS authority text;
  END IF;
  IF to_regclass('framework_test.schedules') IS NOT NULL THEN
    ALTER TABLE framework_test.schedules ADD COLUMN IF NOT EXISTS authority text;
  END IF;
  IF to_regclass('framework_test.workflows') IS NOT NULL THEN
    ALTER TABLE framework_test.workflows ADD COLUMN IF NOT EXISTS authority text;
  END IF;
END
$migration$;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0009_durable_execution_authority') ON CONFLICT (migration_id) DO NOTHING;
