-- Domain schedules. Recurring schedules. A due schedule adds a job, so this needs the jobs domain.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('schedules') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.schedules (
  id text NOT NULL,
  scope text NOT NULL,
  scope_key text,
  job_type text NOT NULL,
  job_version integer NOT NULL,
  tenant_id text,
  payload text NOT NULL,
  cron_expression text NOT NULL,
  timezone text NOT NULL,
  enabled boolean DEFAULT true NOT NULL,
  overlap_policy text NOT NULL,
  misfire_policy text NOT NULL,
  next_run_at timestamp with time zone,
  last_run_at timestamp with time zone,
  last_status text,
  last_error text,
  lease_owner text,
  lease_expires_at timestamp with time zone,
  claim_token text,
  paused boolean DEFAULT false NOT NULL,
  effective_from timestamp with time zone,
  effective_until timestamp with time zone,
  remaining_occurrences integer,
  calendar_exclusion_key text,
  owner text,
  description text,
  failure_count integer DEFAULT 0 NOT NULL,
  authority text,
  quarantined_at timestamp with time zone,
  quarantine_reason text,
  CONSTRAINT schedules_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS schedules_due_idx ON framework_test.schedules (enabled, next_run_at);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('schedules/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
