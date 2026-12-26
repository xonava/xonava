-- Domain jobs. Background jobs, their attempts and progress.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('jobs') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.job_executions (
  id text NOT NULL,
  job_id text NOT NULL,
  attempt integer NOT NULL,
  worker_id text NOT NULL,
  status text NOT NULL,
  error_message text,
  started_at timestamp with time zone NOT NULL,
  finished_at timestamp with time zone NOT NULL,
  CONSTRAINT job_executions_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS job_executions_job_idx ON framework_test.job_executions (job_id);
CREATE TABLE IF NOT EXISTS framework_test.job_progress (
  job_id text NOT NULL,
  attempt integer NOT NULL,
  sequence bigint NOT NULL,
  percent double precision,
  checkpoint jsonb,
  updated_at timestamp with time zone NOT NULL,
  CONSTRAINT job_progress_pkey PRIMARY KEY (job_id)
);
CREATE TABLE IF NOT EXISTS framework_test.jobs (
  id text NOT NULL,
  job_type text NOT NULL,
  job_version integer NOT NULL,
  tenant_id text,
  scope text NOT NULL,
  scope_key text,
  payload text NOT NULL,
  status text NOT NULL,
  priority integer DEFAULT 0 NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  max_attempts integer DEFAULT 3 NOT NULL,
  run_at timestamp with time zone NOT NULL,
  next_attempt_at timestamp with time zone,
  lease_owner text,
  lease_expires_at timestamp with time zone,
  claim_token text,
  idempotency_key text,
  idempotency_scope text NOT NULL,
  fingerprint text NOT NULL,
  correlation_id text,
  last_error text,
  result_payload text,
  metadata text,
  partition_key text,
  authority text,
  created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  started_at timestamp with time zone,
  completed_at timestamp with time zone,
  trace_context text,
  CONSTRAINT jobs_idempotency_uq UNIQUE (idempotency_scope, idempotency_key),
  CONSTRAINT jobs_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS jobs_claim_idx ON framework_test.jobs (priority, run_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text, 'running'::text]));
CREATE INDEX IF NOT EXISTS jobs_completed_idx ON framework_test.jobs (status, completed_at);
CREATE INDEX IF NOT EXISTS jobs_correlation_idx ON framework_test.jobs (correlation_id, run_at);
CREATE INDEX IF NOT EXISTS jobs_due_idx ON framework_test.jobs (status, next_attempt_at, priority);
CREATE INDEX IF NOT EXISTS jobs_list_idx ON framework_test.jobs (scope, tenant_id, id);
CREATE INDEX IF NOT EXISTS jobs_list_status_idx ON framework_test.jobs (scope, tenant_id, status, id);
CREATE INDEX IF NOT EXISTS jobs_partition_head_idx ON framework_test.jobs (partition_key, scope, tenant_id, status) WHERE (partition_key IS NOT NULL);
CREATE INDEX IF NOT EXISTS jobs_tenant_claim_idx ON framework_test.jobs (tenant_id, priority, run_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text, 'running'::text]));
CREATE INDEX IF NOT EXISTS jobs_waiting_idx ON framework_test.jobs (COALESCE(next_attempt_at, run_at)) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text]));
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('jobs/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
