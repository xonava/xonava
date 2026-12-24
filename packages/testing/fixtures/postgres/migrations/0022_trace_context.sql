-- 0.12: one trace (docs/spec/telemetry.md). The W3C trace context a job run or workflow step continues: nullable text, observational
-- only (not part of the authority or of the idempotency fingerprint), and existing rows keep NULL.
-- The index build blocks writes to jobs for its duration.
-- ADD COLUMN IF NOT EXISTS (nullable, no default) is a catalog-only change on PostgreSQL and is safe to re-run.
-- The jobs table may belong to the deployment, hence the existence guards; map the column as `traceContext` in the job store's column
-- map. Apply after 0021: the migration records itself in the schema version table.
DO $migration$
BEGIN
  IF to_regclass('framework_test.jobs') IS NOT NULL THEN
    ALTER TABLE framework_test.jobs ADD COLUMN IF NOT EXISTS trace_context text;
    -- Queue metrics read the jobs that wait, in the order they became due (collectQueueMetrics).
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'framework_test' AND table_name = 'jobs' AND column_name = 'next_attempt_at') THEN
      CREATE INDEX IF NOT EXISTS jobs_waiting_idx ON framework_test.jobs ((COALESCE(next_attempt_at, run_at))) WHERE status IN ('pending', 'retrying');
    END IF;
  END IF;
  IF to_regclass('framework_test.workflows') IS NOT NULL THEN
    ALTER TABLE framework_test.workflows ADD COLUMN IF NOT EXISTS trace_context text;
  END IF;
END
$migration$;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0022_trace_context') ON CONFLICT (migration_id) DO NOTHING;
