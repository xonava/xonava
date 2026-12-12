-- Child workflows (0.7.x, docs/spec/workflow.md, "Child workflows"). A workflow step can start child workflows in the same transaction as its own
-- transition: the child row records the parent that started it (`parent_id`), the key that step gave it (`child_key`, unique per parent), its depth
-- below a root instance (`depth`, 0 for every existing row) and, while its result has not been delivered to the parent, when it started waiting for
-- that delivery (`settle_pending_at`; NULL for a root instance and for a settled child) and the root of its tree (`root_id`, NULL for a root instance; the tree-size limit counts the
-- rows that name a root, under that root's row lock). Every column is added without rewriting the table (a constant
-- default and nullable columns are catalog-only changes on PostgreSQL 11 and later). Existing rows are root instances and keep working unchanged;
-- nothing reads the columns until a dispatcher opts in with `childWorkflows`. The partial indexes hold only child rows. There is no foreign key from
-- parent_id to workflows(id): no framework path deletes an instance, and the signal prune only deletes receipts. Every statement is guarded or
-- IF NOT EXISTS, so the file is safe to re-run. The existence guard keeps it safe where the table is missing.
DO $migration$
BEGIN
  IF to_regclass('framework_test.workflows') IS NOT NULL THEN
    ALTER TABLE framework_test.workflows ADD COLUMN IF NOT EXISTS parent_id text, ADD COLUMN IF NOT EXISTS child_key text, ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS settle_pending_at timestamptz, ADD COLUMN IF NOT EXISTS root_id text;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'framework_test.workflows'::regclass AND conname = 'workflows_child_chk') THEN
      ALTER TABLE framework_test.workflows ADD CONSTRAINT workflows_child_chk CHECK ((parent_id IS NULL AND child_key IS NULL AND root_id IS NULL AND settle_pending_at IS NULL AND depth = 0) OR (parent_id IS NOT NULL AND child_key IS NOT NULL AND root_id IS NOT NULL AND depth >= 1));
    END IF;
    CREATE UNIQUE INDEX IF NOT EXISTS workflows_parent_key_uq ON framework_test.workflows (parent_id, child_key) WHERE parent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS workflows_root_idx ON framework_test.workflows (root_id) WHERE root_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS workflows_settle_idx ON framework_test.workflows (settle_pending_at) WHERE settle_pending_at IS NOT NULL;
  END IF;
END
$migration$;
-- Apply after 0011: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0012_workflow_children') ON CONFLICT (migration_id) DO NOTHING;
