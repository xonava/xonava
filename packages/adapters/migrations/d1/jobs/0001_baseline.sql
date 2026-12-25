-- Domain jobs. Background jobs, their attempts and progress.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('jobs', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS job_executions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, attempt INTEGER NOT NULL, worker_id TEXT NOT NULL, status TEXT NOT NULL, error_message TEXT, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS job_executions_job_idx ON job_executions (job_id);
CREATE TABLE IF NOT EXISTS job_progress (job_id TEXT PRIMARY KEY, attempt INTEGER NOT NULL, sequence INTEGER NOT NULL, percent REAL, checkpoint TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, job_version INTEGER NOT NULL, tenant_id TEXT, scope TEXT NOT NULL, scope_key TEXT, payload TEXT NOT NULL, status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, run_at INTEGER NOT NULL, next_attempt_at INTEGER, lease_owner TEXT, lease_expires_at INTEGER, claim_token TEXT, idempotency_key TEXT, idempotency_scope TEXT NOT NULL, fingerprint TEXT NOT NULL, correlation_id TEXT, last_error TEXT, result_payload TEXT, metadata TEXT, partition_key TEXT, authority TEXT, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER, trace_context TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_idempotency_uq ON jobs (idempotency_scope, idempotency_key);
CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (status, next_attempt_at, priority);
CREATE INDEX IF NOT EXISTS jobs_correlation_idx ON jobs (correlation_id, run_at);
CREATE INDEX IF NOT EXISTS jobs_partition_head_idx ON jobs (partition_key, scope, tenant_id, status) WHERE partition_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_completed_idx ON jobs (status, completed_at);
CREATE INDEX IF NOT EXISTS jobs_list_idx ON jobs (scope, tenant_id, id);
CREATE INDEX IF NOT EXISTS jobs_list_status_idx ON jobs (scope, tenant_id, status, id);
CREATE INDEX IF NOT EXISTS jobs_claim_idx ON jobs (priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
CREATE INDEX IF NOT EXISTS jobs_tenant_claim_idx ON jobs (tenant_id, priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
CREATE INDEX IF NOT EXISTS jobs_waiting_idx ON jobs (COALESCE(next_attempt_at, run_at)) WHERE status IN ('pending', 'retrying');
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('jobs/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
