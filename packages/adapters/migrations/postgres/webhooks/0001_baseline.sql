-- Domain webhooks. Webhook endpoints and deliveries.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('webhooks') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.webhook_deliveries (
  id text NOT NULL,
  tenant_id text NOT NULL,
  endpoint_id text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  body text NOT NULL,
  status text NOT NULL,
  attempts integer NOT NULL,
  generation integer NOT NULL,
  history text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint_idx ON framework_test.webhook_deliveries (tenant_id, endpoint_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_event_uq ON framework_test.webhook_deliveries (endpoint_id, event_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_prune_idx ON framework_test.webhook_deliveries (status, updated_at);
CREATE TABLE IF NOT EXISTS framework_test.webhook_endpoints (
  id text NOT NULL,
  tenant_id text NOT NULL,
  url text NOT NULL,
  description text NOT NULL,
  event_types text NOT NULL,
  status text NOT NULL,
  status_reason text,
  secrets text NOT NULL,
  consecutive_failures integer DEFAULT 0 NOT NULL,
  version integer NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_tenant_idx ON framework_test.webhook_endpoints (tenant_id, id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('webhooks/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
