-- 0.11: service accounts and scoped API keys (docs/spec/machine-identity.md). New tables only; nothing reads them until an application uses the module.
CREATE TABLE IF NOT EXISTS framework_test.service_accounts (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL CONSTRAINT service_accounts_status_check CHECK (status IN ('active','disabled')),
  owner text NOT NULL,
  attributes jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  revision integer NOT NULL
);
CREATE INDEX IF NOT EXISTS service_accounts_scope_idx ON framework_test.service_accounts (scope_id, id);
CREATE TABLE IF NOT EXISTS framework_test.api_keys (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  account_id text NOT NULL,
  secret_hash text NOT NULL,
  last_four text NOT NULL,
  scopes jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  last_used_at timestamptz,
  successor_key_id text,
  revision integer NOT NULL
);
CREATE INDEX IF NOT EXISTS api_keys_account_idx ON framework_test.api_keys (scope_id, account_id, id);
CREATE INDEX IF NOT EXISTS api_keys_expires_idx ON framework_test.api_keys (expires_at);
CREATE INDEX IF NOT EXISTS api_keys_revoked_idx ON framework_test.api_keys (revoked_at);
CREATE TABLE IF NOT EXISTS framework_test.machine_identity_claims (
  id text PRIMARY KEY,
  fingerprint text NOT NULL,
  target_id text NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_identity_claims_target_idx ON framework_test.machine_identity_claims (target_id);
-- Apply after 0018: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0019_machine_identity') ON CONFLICT (migration_id) DO NOTHING;
