---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Quotas can be used on their own. `createQuota({ port, quotas })` declares named limits once and offers `consume`, `tryConsume`, `inspect` and `release`; a full quota throws `QuotaExceededError` (HTTP 429 with `Retry-After`). New stores: `DrizzlePgQuotaStore`, `DrizzleMySqlQuotaStore`, `DrizzleD1QuotaStore` (also for libSQL) and `createInMemoryQuotaStore`. The limit is never exceeded under concurrency, and an idempotency key counts once. `quotaRetentionPrune` deletes finished windows. `runQuotaStoreContractTests` checks a store of your own. Apply one new migration before deploying: PostgreSQL `0025_quotas.sql`, MySQL `0027_quotas.sql`, D1 and libSQL `0026_quotas.sql`. See `docs/guides/quotas.md`.
