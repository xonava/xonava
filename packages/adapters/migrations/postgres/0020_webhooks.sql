-- 0.11: webhook endpoints and deliveries (docs/spec/webhooks.md). New tables only, safe to re-run. Timestamps are ISO 8601 UTC text.
CREATE TABLE IF NOT EXISTS framework_test.webhook_endpoints (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  url text NOT NULL,
  description text NOT NULL,
  event_types text NOT NULL,
  status text NOT NULL,
  status_reason text,
  secrets text NOT NULL,
  consecutive_failures integer NOT NULL DEFAULT 0,
  version integer NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_tenant_idx ON framework_test.webhook_endpoints (tenant_id, id);
CREATE TABLE IF NOT EXISTS framework_test.webhook_deliveries (
  id text PRIMARY KEY,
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
  updated_at text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_event_uq ON framework_test.webhook_deliveries (endpoint_id, event_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint_idx ON framework_test.webhook_deliveries (tenant_id, endpoint_id, id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_prune_idx ON framework_test.webhook_deliveries (status, updated_at);
-- Apply after 0017: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0020_webhooks') ON CONFLICT (migration_id) DO NOTHING;
