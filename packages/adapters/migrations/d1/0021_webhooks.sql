-- 0.11: webhook endpoints and deliveries (docs/spec/webhooks.md). One statement per line; safe to re-run.
CREATE TABLE IF NOT EXISTS webhook_endpoints (id text PRIMARY KEY, tenant_id text NOT NULL, url text NOT NULL, description text NOT NULL, event_types text NOT NULL, status text NOT NULL, status_reason text, secrets text NOT NULL, consecutive_failures integer NOT NULL DEFAULT 0, version integer NOT NULL, created_at text NOT NULL, updated_at text NOT NULL);
CREATE INDEX IF NOT EXISTS webhook_endpoints_tenant_idx ON webhook_endpoints (tenant_id, id);
CREATE TABLE IF NOT EXISTS webhook_deliveries (id text PRIMARY KEY, tenant_id text NOT NULL, endpoint_id text NOT NULL, event_id text NOT NULL, event_type text NOT NULL, body text NOT NULL, status text NOT NULL, attempts integer NOT NULL, generation integer NOT NULL, history text NOT NULL, created_at text NOT NULL, updated_at text NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_event_uq ON webhook_deliveries (endpoint_id, event_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint_idx ON webhook_deliveries (tenant_id, endpoint_id, id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_prune_idx ON webhook_deliveries (status, updated_at);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0021_webhooks', CAST(unixepoch('subsec')*1000 AS INTEGER));
