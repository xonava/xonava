-- Remaining framework tables (0.4.5, docs/KNOWN-LIMITATIONS.md, "Framework schema in drizzle-kit"). Until now PostgreSQL shipped no tables for
-- jobs, job executions, schedules, idempotency receipts, the audit trail, the transactional outbox and tag generations: the deployment declared
-- them. This file creates them in the shape the stores read and write, with the columns of the earlier files already applied
-- (0003 partition-head index, 0005 scope_key, 0007 failure_count, 0009 authority), so a new database needs nothing else.
-- Every statement is IF NOT EXISTS, so it is safe to re-run. A table you created yourself under one of these names is left exactly as it is
-- (this file then adds nothing to it, indexes included: the indexes of jobs and schedules are created only together with the table, so a table
-- with other column names cannot make the file fail): the stores take any table through their column maps. Tables you created under other names
-- are untouched. The names differ from the fixture-only tables of 0001 (`idempotency`, `outbox`, `audit`, `cache_generations`), which no store reads.
-- JSON columns written as text by the stores (jobs and schedules payload, metadata, result_payload, authority; idempotency result and
-- pending_invalidations; audit old_value, new_value, metadata) are `text`, not `jsonb`: the stores write JSON text and drizzle would decode a
-- `jsonb` value a second time on read. The outbox payload and provenance are `jsonb`, as the outbox sink maps them as objects.
-- The framework progress table of 0001 referenced the fixture table j1_jobs, so a progress row for a job of the jobs table below violated
-- that key. The key is dropped here; deployments fence progress on their jobs table, and `prune` removes progress rows whose job is gone.
-- Apply after 0009: the migration records itself in the schema version table.
DO $migration$
BEGIN
  IF to_regclass('framework_test.jobs') IS NULL THEN
    CREATE TABLE framework_test.jobs (id text PRIMARY KEY, job_type text NOT NULL, job_version integer NOT NULL, tenant_id text, scope text NOT NULL, scope_key text, payload text NOT NULL, status text NOT NULL, priority integer NOT NULL DEFAULT 0, attempts integer NOT NULL DEFAULT 0, max_attempts integer NOT NULL DEFAULT 3, run_at timestamptz NOT NULL, next_attempt_at timestamptz, lease_owner text, lease_expires_at timestamptz, claim_token text, idempotency_key text, idempotency_scope text NOT NULL, fingerprint text NOT NULL, correlation_id text, last_error text, result_payload text, metadata text, partition_key text, authority text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), started_at timestamptz, completed_at timestamptz, CONSTRAINT jobs_idempotency_uq UNIQUE (idempotency_scope, idempotency_key));
    CREATE INDEX jobs_due_idx ON framework_test.jobs (status, next_attempt_at, priority);
    CREATE INDEX jobs_correlation_idx ON framework_test.jobs (correlation_id, run_at);
    CREATE INDEX jobs_partition_head_idx ON framework_test.jobs (partition_key, scope, tenant_id, status) WHERE partition_key IS NOT NULL;
  END IF;
END
$migration$;
CREATE TABLE IF NOT EXISTS framework_test.job_executions (id text PRIMARY KEY, job_id text NOT NULL, attempt integer NOT NULL, worker_id text NOT NULL, status text NOT NULL, error_message text, started_at timestamptz NOT NULL, finished_at timestamptz NOT NULL);
DO $migration$
BEGIN
  IF to_regclass('framework_test.schedules') IS NULL THEN
    CREATE TABLE framework_test.schedules (id text PRIMARY KEY, scope text NOT NULL, scope_key text, job_type text NOT NULL, job_version integer NOT NULL, tenant_id text, payload text NOT NULL, cron_expression text NOT NULL, timezone text NOT NULL, enabled boolean NOT NULL DEFAULT true, overlap_policy text NOT NULL, misfire_policy text NOT NULL, next_run_at timestamptz, last_run_at timestamptz, last_status text, last_error text, lease_owner text, lease_expires_at timestamptz, claim_token text, paused boolean NOT NULL DEFAULT false, effective_from timestamptz, effective_until timestamptz, remaining_occurrences integer, calendar_exclusion_key text, owner text, description text, failure_count integer NOT NULL DEFAULT 0, authority text);
    CREATE INDEX schedules_due_idx ON framework_test.schedules (enabled, next_run_at);
  END IF;
END
$migration$;
CREATE TABLE IF NOT EXISTS framework_test.idempotency_receipts (id text NOT NULL, scope text NOT NULL, key text NOT NULL, fingerprint text NOT NULL, token text NOT NULL, status text NOT NULL, result text, resource_entity text, resource_id text, resource_version text, pending_invalidations text, finalizer_claim_owner text, finalizer_claim_token text, finalizer_claim_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, PRIMARY KEY (scope, key), CONSTRAINT idempotency_receipts_id_uq UNIQUE (id));
CREATE TABLE IF NOT EXISTS framework_test.audit_records (id text PRIMARY KEY, created_at timestamptz NOT NULL, tenant_id text, action text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, actor_id text NOT NULL, actor_type text NOT NULL, old_value text, new_value text, metadata text);
CREATE TABLE IF NOT EXISTS framework_test.outbox_events (id text PRIMARY KEY, tenant_id text, idempotency_scope text NOT NULL, idempotency_key text NOT NULL, event_fingerprint text NOT NULL, event_type text NOT NULL, event_version integer NOT NULL, aggregate_type text NOT NULL, aggregate_id text NOT NULL, payload jsonb NOT NULL, provenance jsonb, occurred_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), CONSTRAINT outbox_events_scope_key_uq UNIQUE (idempotency_scope, idempotency_key));
CREATE TABLE IF NOT EXISTS framework_test.tag_generations (tag text PRIMARY KEY, generation integer NOT NULL);
ALTER TABLE framework_test.job_progress DROP CONSTRAINT IF EXISTS job_progress_job_id_fkey;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0010_remaining_framework_tables') ON CONFLICT (migration_id) DO NOTHING;
