-- Domain reference. Tables no shipped store uses. The framework's own test suites and examples write to them.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('reference') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.audit (
  id text NOT NULL,
  tenant_id text NOT NULL,
  record_id text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT audit_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS framework_test.cache_generations (
  scope text NOT NULL,
  generation bigint DEFAULT 0 NOT NULL,
  CONSTRAINT cache_generations_pkey PRIMARY KEY (scope)
);
CREATE TABLE IF NOT EXISTS framework_test.ev1_business_effects (
  id text NOT NULL,
  value text NOT NULL,
  CONSTRAINT ev1_business_effects_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS framework_test.finalizers (
  finalizer_key text NOT NULL,
  owner text NOT NULL,
  fence bigint NOT NULL,
  state text NOT NULL,
  CONSTRAINT finalizers_pkey PRIMARY KEY (finalizer_key)
);
CREATE TABLE IF NOT EXISTS framework_test.idempotency (
  scope text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  status text NOT NULL,
  response jsonb,
  CONSTRAINT idempotency_pkey PRIMARY KEY (scope, key)
);
CREATE TABLE IF NOT EXISTS framework_test.j1_jobs (
  id text NOT NULL,
  worker_id text NOT NULL,
  claim_token text NOT NULL,
  attempt integer NOT NULL,
  lease_expires_at timestamp with time zone NOT NULL,
  CONSTRAINT j1_jobs_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS framework_test.leases (
  lease_key text NOT NULL,
  owner text NOT NULL,
  fence bigint NOT NULL,
  expires_at_ms bigint NOT NULL,
  CONSTRAINT leases_pkey PRIMARY KEY (lease_key)
);
CREATE TABLE IF NOT EXISTS framework_test.outbox (
  id text NOT NULL,
  tenant_id text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT outbox_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS framework_test.records (
  id text NOT NULL,
  tenant_id text NOT NULL,
  value jsonb NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  CONSTRAINT records_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS records_tenant_idx ON framework_test.records (tenant_id, id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('reference/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
