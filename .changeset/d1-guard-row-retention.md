---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

D1 guard rows can be pruned. Every D1 atomic batch that updates or deletes, or commits an idempotency key, writes a guard row to `idempotency_assertions`, and nothing deleted them. Migration `0012_assertion_retention` adds `created_at_ms`, the batches stamp it, `createDrizzleD1AssertionRetention` (`@xonava/adapters/drizzle-d1`) deletes guard rows older than a window in bounded batches, and `assertionRetentionPrune` (`@xonava/core/execution`) registers it with the retention runner. Opt-in: nothing is deleted until you schedule it. Apply `0012` before running workers of this version.
