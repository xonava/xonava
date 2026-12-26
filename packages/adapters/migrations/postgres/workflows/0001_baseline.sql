-- Domain workflows. Workflow instances and the signals sent to them.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('workflows') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.workflows (
  id text NOT NULL,
  workflow_type text NOT NULL,
  workflow_version integer NOT NULL,
  execution_scope jsonb NOT NULL,
  status text NOT NULL,
  current_step text NOT NULL,
  variables jsonb NOT NULL,
  step_attempt integer DEFAULT 0 NOT NULL,
  compensation_stack jsonb DEFAULT '[]'::jsonb NOT NULL,
  waiting_signal text,
  wake_at timestamp with time zone,
  outcome text,
  failure jsonb,
  revision bigint DEFAULT 0 NOT NULL,
  lease_owner text,
  claim_token text,
  lease_expires_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  resume_signal_id text,
  authority text,
  parent_id text,
  child_key text,
  depth integer DEFAULT 0 NOT NULL,
  settle_pending_at timestamp with time zone,
  root_id text,
  trace_context text,
  CONSTRAINT workflows_child_chk CHECK ((((parent_id IS NULL) AND (child_key IS NULL) AND (root_id IS NULL) AND (settle_pending_at IS NULL) AND (depth = 0)) OR ((parent_id IS NOT NULL) AND (child_key IS NOT NULL) AND (root_id IS NOT NULL) AND (depth >= 1)))),
  CONSTRAINT workflows_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS workflows_due_idx ON framework_test.workflows (status, wake_at, lease_expires_at, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS workflows_parent_key_uq ON framework_test.workflows (parent_id, child_key) WHERE (parent_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS workflows_root_idx ON framework_test.workflows (root_id) WHERE (root_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS workflows_settle_idx ON framework_test.workflows (settle_pending_at) WHERE (settle_pending_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS workflows_status_id_idx ON framework_test.workflows (status, id);
CREATE INDEX IF NOT EXISTS workflows_status_updated_idx ON framework_test.workflows (status, updated_at);
CREATE INDEX IF NOT EXISTS workflows_type_id_idx ON framework_test.workflows (workflow_type, id);
CREATE TABLE IF NOT EXISTS framework_test.workflow_signals (
  id text NOT NULL,
  instance_id text NOT NULL,
  name text NOT NULL,
  payload jsonb NOT NULL,
  delivered_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  consumed_at timestamp with time zone,
  consumed_revision bigint,
  closed_at timestamp with time zone,
  closed_reason text,
  CONSTRAINT workflow_signals_closed_chk CHECK ((((closed_at IS NULL) AND (closed_reason IS NULL)) OR ((closed_at IS NOT NULL) AND (closed_reason = ANY (ARRAY['terminal'::text, 'cancelled'::text])) AND (consumed_at IS NULL)))),
  CONSTRAINT workflow_signals_pkey PRIMARY KEY (instance_id, id),
  CONSTRAINT workflow_signals_seq_uq UNIQUE (seq),
  CONSTRAINT workflow_signals_instance_id_fkey FOREIGN KEY (instance_id) REFERENCES framework_test.workflows(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS workflow_signals_closed_idx ON framework_test.workflow_signals (closed_at) WHERE (closed_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS workflow_signals_consumed_idx ON framework_test.workflow_signals (consumed_at) WHERE (consumed_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS workflow_signals_id_idx ON framework_test.workflow_signals (id);
CREATE INDEX IF NOT EXISTS workflow_signals_pending_idx ON framework_test.workflow_signals (instance_id, name, seq) WHERE ((consumed_at IS NULL) AND (closed_at IS NULL));
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('workflows/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
