-- Tenant fairness (0.10, docs/spec/execution.md "Tenant fairness"). Opt-in: a dispatcher that does not set `fairness` never reads this index. Adding a secondary index
-- builds in place and adds one index write to `jobs`. MySQL cannot guard ADD KEY: the fixture bootstrap applies this file only while `jobs_tenant_claim_idx` is missing.
-- A fair claim finds the tenants that have due work with one index seek per tenant, and reads one tenant's due jobs in `priority, run_at, id` order. Like `jobs_claim_idx`
-- it leads with the virtual `claimable` column (0016), so it holds the open jobs only in effect and the claim query tests `claimable = 1`.
ALTER TABLE jobs ADD KEY jobs_tenant_claim_idx (claimable, tenant_id, priority, run_at, id);
-- Apply after 0017: the last statement records the migration in the schema version table.
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0018_tenant_fairness');
