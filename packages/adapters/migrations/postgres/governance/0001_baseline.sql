-- Domain governance. Erasure and export requests, and the keys of a subject's encrypted fields.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('governance') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.governance_requests (
  id text NOT NULL,
  tenant_id text NOT NULL,
  kind text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  state text NOT NULL,
  revision integer NOT NULL,
  reason text NOT NULL,
  requested_by text NOT NULL,
  progress text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone,
  CONSTRAINT governance_requests_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS governance_requests_subject_idx ON framework_test.governance_requests (tenant_id, subject_type, subject_id);
CREATE TABLE IF NOT EXISTS framework_test.governance_subject_keys (
  tenant_id text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  wrapped_by text,
  wrapped text,
  CONSTRAINT governance_subject_keys_pkey PRIMARY KEY (tenant_id, subject_type, subject_id)
);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('governance/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
