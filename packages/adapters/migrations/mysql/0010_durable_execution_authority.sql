-- Durable execution authority (0.4.3, docs/spec/authority.md, "Durable execution authority"). Jobs, workflow instances and schedules
-- carry the authority they run under: one versioned, canonical-JSON document (`framework.execution-authority`, version 1) holding
-- the identity provenance, scope, causation, basis, issue time, revalidation policy and definition version. The column is MEDIUMTEXT
-- (the format allows 128 KiB) so the canonical bytes are stored exactly; it is nullable, and existing rows keep NULL. A worker never claims a
-- NULL row (backfill the column before upgrading to 0.5.0, which removed the 0.4 `legacyAuthority` opt-in).
-- Appending a nullable column is an INSTANT change on MySQL 8.0.12 and later (no table rebuild).
-- MySQL cannot guard ADD COLUMN, so the fixture bootstrap applies this file only while jobs.authority is missing.
-- Apply after 0009: the last statement records the migration in the schema version table.
ALTER TABLE jobs ADD COLUMN authority MEDIUMTEXT NULL;
ALTER TABLE schedules ADD COLUMN authority MEDIUMTEXT NULL;
ALTER TABLE workflows ADD COLUMN authority MEDIUMTEXT NULL;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0010_durable_execution_authority');
