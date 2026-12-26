-- Domain reference. Tables no shipped store uses. The framework's own test suites and examples write to them.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('reference', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_audit (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS framework_cache_generations (scope TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS framework_ev1_business_effects (id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS framework_finalizers (finalizer_key TEXT PRIMARY KEY, owner TEXT NOT NULL, fence INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS framework_idempotency (scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL, response TEXT, PRIMARY KEY (scope, key));
CREATE TABLE IF NOT EXISTS framework_j1_jobs (id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, claim_token TEXT NOT NULL, attempt INTEGER NOT NULL, lease_expires_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS framework_job_progress (job_id TEXT PRIMARY KEY REFERENCES framework_j1_jobs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL, sequence INTEGER NOT NULL, percent REAL, checkpoint TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS framework_leases (lease_key TEXT PRIMARY KEY, owner TEXT NOT NULL, fence INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS framework_outbox (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS framework_records (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS framework_records_tenant_idx ON framework_records (tenant_id, id);
CREATE TABLE IF NOT EXISTS framework_workflow_signals_before_0008 (id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES framework_workflows(id) ON DELETE CASCADE, name TEXT NOT NULL, payload TEXT NOT NULL, delivered_at_ms INTEGER NOT NULL, seq INTEGER, consumed_at_ms INTEGER, consumed_revision INTEGER);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('reference/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
