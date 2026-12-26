---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Quotas can be used on their own. `createQuota({ port, quotas })` declares named limits once and offers `consume`, `tryConsume`, `inspect` and `release`; a full quota throws `QuotaExceededError` (HTTP 429 with `Retry-After`). New stores: `DrizzlePgQuotaStore`, `DrizzleMySqlQuotaStore`, `DrizzleD1QuotaStore` (also for libSQL) and `createInMemoryQuotaStore`. The limit is never exceeded under concurrency, and an idempotency key counts once. `quotaRetentionPrune` deletes finished windows. `runQuotaStoreContractTests` checks a store of your own. Run `xonava migrate apply` before deploying: it creates the two quota tables (the `quotas` domain). See `docs/guides/quotas.md`.
