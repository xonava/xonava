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
-- Apply after 0010: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0011_quarantine_and_retention') ON CONFLICT (migration_id) DO NOTHING;
