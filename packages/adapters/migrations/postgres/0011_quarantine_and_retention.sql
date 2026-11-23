-- Quarantine and retention columns (0.4.5, docs/KNOWN-LIMITATIONS.md). Every statement is guarded or IF NOT EXISTS, so the file is safe to re-run.
-- Schedule quarantine: a schedule row whose scope cannot be decoded used to make claimDueSchedules throw, so the other schedules of the
-- batch waited for their leases to expire. The store now sets such a row aside: quarantined_at is when, quarantine_reason a code (never row
-- content). A quarantined row is never claimed until an operator clears both columns (`clearScheduleQuarantine`). ADD COLUMN of a nullable
-- column without a default does not rewrite the table. The schedules table belongs to the deployment, hence the existence guard.
DO $migration$
BEGIN
  IF to_regclass('framework_test.schedules') IS NOT NULL THEN
    ALTER TABLE framework_test.schedules ADD COLUMN IF NOT EXISTS quarantined_at timestamptz, ADD COLUMN IF NOT EXISTS quarantine_reason text;
  END IF;
END
$migration$;
-- Closed signal receipts: the pending receipts of an instance that becomes terminal or is cancelled used to be kept forever. The store now
-- closes them in the same transaction as the transition: closed_at is when, closed_reason is 'terminal' or 'cancelled'. A closed receipt is not
-- consumed (consumed_at stays NULL; the check below keeps the two exclusive), so the consumed receipts of an (instance, name) stay a prefix of
-- its delivery order. The pending index now excludes closed receipts, and two partial indexes serve the retention prune. The index swap drops and
-- recreates workflow_signals_pending_idx only while its definition lacks closed_at, so re-running the file does not rebuild it; the rebuild holds
-- a lock on workflow_signals while it runs (short for a receipt table). The existence guard keeps the file safe where the table is missing.
DO $migration$
BEGIN
  IF to_regclass('framework_test.workflow_signals') IS NOT NULL THEN
    ALTER TABLE framework_test.workflow_signals ADD COLUMN IF NOT EXISTS closed_at timestamptz, ADD COLUMN IF NOT EXISTS closed_reason text;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'framework_test.workflow_signals'::regclass AND conname = 'workflow_signals_closed_chk') THEN
      ALTER TABLE framework_test.workflow_signals ADD CONSTRAINT workflow_signals_closed_chk CHECK ((closed_at IS NULL AND closed_reason IS NULL) OR (closed_at IS NOT NULL AND closed_reason IN ('terminal', 'cancelled') AND consumed_at IS NULL));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'framework_test' AND tablename = 'workflow_signals' AND indexname = 'workflow_signals_pending_idx' AND indexdef LIKE '%closed_at IS NULL%') THEN
      DROP INDEX IF EXISTS framework_test.workflow_signals_pending_idx;
      CREATE INDEX workflow_signals_pending_idx ON framework_test.workflow_signals (instance_id, name, seq) WHERE consumed_at IS NULL AND closed_at IS NULL;
    END IF;
    CREATE INDEX IF NOT EXISTS workflow_signals_closed_idx ON framework_test.workflow_signals (closed_at) WHERE closed_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS workflow_signals_consumed_idx ON framework_test.workflow_signals (consumed_at) WHERE consumed_at IS NOT NULL;
  END IF;
END
$migration$;
-- Apply after 0010: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0011_quarantine_and_retention') ON CONFLICT (migration_id) DO NOTHING;
