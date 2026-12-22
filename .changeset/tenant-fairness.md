---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Tenant fairness for job claims (opt-in). `DispatcherConfig.fairness` (and `ClaimDueJobsArgs.fairness`) shares a claim's slots between the tenants that have due work, so one tenant's backlog no longer delays the others: every tenant with work is offered a share within `ceil(tenants / claimLimit)` claims, and `maxRunningPerTenant` limits one tenant's live running jobs. A `system` requester must set `fairness.reach: "all-tenants"`, because its fair claim takes the jobs of every tenant, which a plain claim never does; a tenant or platform requester may not set it. A fair claim takes no job before its `run_at` and never reads jobs scheduled for later. Priority and partition order hold inside a tenant, not across tenants. New: `fairClaim` and related types from `@xonava/core/execution`, `capabilities.tenantFairness` (required of a custom job store used with `fairness`), and PostgreSQL migration 0016, MySQL 0018 and D1 0017 (one index on `jobs`). Without the setting, the claim order and its SQL are unchanged.
