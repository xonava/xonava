-- Domain audit. The audit trail and its tamper-evident chain.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('audit') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.audit_chain_heads (
  scope text NOT NULL,
  seq bigint NOT NULL,
  mac text NOT NULL,
  CONSTRAINT audit_chain_heads_pkey PRIMARY KEY (scope)
);
CREATE TABLE IF NOT EXISTS framework_test.audit_chain_markers (
  scope text NOT NULL,
  through_seq bigint NOT NULL,
  through_mac text NOT NULL,
  at_ms bigint NOT NULL,
  kid text NOT NULL,
  mac text NOT NULL,
  CONSTRAINT audit_chain_markers_pkey PRIMARY KEY (scope, through_seq)
);
CREATE TABLE IF NOT EXISTS framework_test.audit_records (
  id text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  tenant_id text,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  actor_id text NOT NULL,
  actor_type text NOT NULL,
  old_value text,
  new_value text,
  metadata text,
  seal text,
  seal_kid text,
  field_digests text,
  erased text,
  chain_scope text,
  chain_seq bigint,
  chain_prev text,
  chain_mac text,
  chain_kid text,
  reason text,
  CONSTRAINT audit_records_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS audit_records_chain_uq ON framework_test.audit_records (chain_scope, chain_seq);
CREATE INDEX IF NOT EXISTS audit_records_created_idx ON framework_test.audit_records (created_at);
CREATE INDEX IF NOT EXISTS audit_records_pending_idx ON framework_test.audit_records (created_at, id) WHERE ((seal IS NOT NULL) AND (chain_seq IS NULL));
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('audit/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
