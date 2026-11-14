-- Workflow signal identity is per instance (0.4.3, docs/spec/workflow.md, "Signals"). A signal id used to be the primary key of
-- workflow_signals, so the same id on another instance (or in another tenant) was dropped as a duplicate. The unique key is now
-- (instance_id, id): an instance id belongs to exactly one execution scope (workflows.id is the primary key), so the key also
-- separates tenants. Global deduplication is an explicit per-delivery option (`dedupe: "global"`); the store enforces it with a
-- lookup, for which workflow_signals_id_idx makes the id lookup an index probe.
-- Existing data needs no change: the old primary key made every id unique, so every (instance_id, id) pair is unique too. The new
-- constraint is added before the old one is dropped, so uniqueness is never missing, and every step is guarded: the file is safe to re-run.
-- ADD CONSTRAINT ... UNIQUE builds its index under an ACCESS EXCLUSIVE lock on workflow_signals (a table scan; short for a receipt table).
-- The old key is named workflow_signals_pkey (the default for the reference table); a renamed table needs its own constraint name.
-- Apply after 0007: the last statement records the migration in the schema version table.
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'framework_test.workflow_signals'::regclass AND conname = 'workflow_signals_instance_signal_uq') THEN
    ALTER TABLE framework_test.workflow_signals ADD CONSTRAINT workflow_signals_instance_signal_uq UNIQUE (instance_id, id);
  END IF;
END
$migration$;
ALTER TABLE framework_test.workflow_signals DROP CONSTRAINT IF EXISTS workflow_signals_pkey;
ALTER TABLE framework_test.workflow_signals ALTER COLUMN id SET NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_signals_id_idx ON framework_test.workflow_signals (id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0008_workflow_signal_scope') ON CONFLICT (migration_id) DO NOTHING;
