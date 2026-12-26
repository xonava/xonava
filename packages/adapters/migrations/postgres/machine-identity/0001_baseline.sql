-- Domain machine-identity. Service accounts and API keys.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('machine-identity') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.api_keys (
  id text NOT NULL,
  scope_id text NOT NULL,
  account_id text NOT NULL,
  secret_hash text NOT NULL,
  last_four text NOT NULL,
  scopes jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone,
  revoked_at timestamp with time zone,
  revoked_by text,
  last_used_at timestamp with time zone,
  successor_key_id text,
  revision integer NOT NULL,
  CONSTRAINT api_keys_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS api_keys_account_idx ON framework_test.api_keys (scope_id, account_id, id);
CREATE INDEX IF NOT EXISTS api_keys_expires_idx ON framework_test.api_keys (expires_at);
CREATE INDEX IF NOT EXISTS api_keys_revoked_idx ON framework_test.api_keys (revoked_at);
CREATE TABLE IF NOT EXISTS framework_test.machine_identity_claims (
  id text NOT NULL,
  fingerprint text NOT NULL,
  target_id text NOT NULL,
  CONSTRAINT machine_identity_claims_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS machine_identity_claims_target_idx ON framework_test.machine_identity_claims (target_id);
CREATE TABLE IF NOT EXISTS framework_test.service_accounts (
  id text NOT NULL,
  scope_id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL,
  owner text NOT NULL,
  attributes jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  revision integer NOT NULL,
  CONSTRAINT service_accounts_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text]))),
  CONSTRAINT service_accounts_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS service_accounts_scope_idx ON framework_test.service_accounts (scope_id, id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('machine-identity/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
