-- Tenant fairness (0.10, docs/spec/execution.md "Tenant fairness"). Opt-in: a dispatcher that does not set `fairness` never reads this index. One statement per line (D1 exec).
-- The statement is CREATE INDEX IF NOT EXISTS, so the file is safe to re-run. It adds one index write to `jobs`, and D1 bills those writes.
-- A fair claim finds the tenants that have due work with one index seek per tenant, and reads one tenant's due jobs in `priority, run_at, id` order. Like `jobs_claim_idx` it holds only the claimable rows, and the claim query repeats the same `status IN (...)` term so SQLite uses it.
CREATE INDEX IF NOT EXISTS jobs_tenant_claim_idx ON jobs (tenant_id, priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
-- Apply after 0016: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0017_tenant_fairness', CAST(unixepoch('subsec')*1000 AS INTEGER));
