-- Tenant fairness (0.10, docs/spec/execution.md "Tenant fairness"). Opt-in: a dispatcher that does not set `fairness` never reads this index. All statements are
-- CREATE INDEX IF NOT EXISTS, so the file is safe to re-run. It adds one index write to `jobs`. On a large table create it with CREATE INDEX CONCURRENTLY first
-- (outside a transaction), then apply this file: the IF NOT EXISTS statement is then a no-op.
-- A fair claim finds the tenants that have due work with one index seek per tenant (the first claimable row past the previous tenant), and reads one tenant's
-- due jobs in `priority, run_at, id` order from the same index. Like `jobs_claim_idx` it holds only the rows that can be claimed. The jobs that have no tenant
-- are the NULL entries, read the same way.
CREATE INDEX IF NOT EXISTS jobs_tenant_claim_idx ON framework_test.jobs (tenant_id, priority, run_at, id) WHERE status IN ('pending', 'retrying', 'running');
-- Apply after 0015: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0016_tenant_fairness') ON CONFLICT (migration_id) DO NOTHING;
