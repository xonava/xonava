---
"@xonava/core": patch
"@xonava/adapters": patch
---

Idempotency retention. The PostgreSQL, MySQL and D1 idempotency stores implement the new `IdempotencyRetentionPort`: `prune({ retention: { completedTtlMs, abandonedTtlMs }, limit })` deletes up to `limit` completed reservations older than `completedTtlMs` and in-progress reservations idle for `abandonedTtlMs`, by the database clock. `abandonedTtlMs` must be at least `MAX_IDEMPOTENCY_LEASE_MS` (24 hours), so no live reservation is pruned; business-committed and poisoned reservations are never pruned; a reservation renewed, taken over or completed during a prune is kept. Nothing is deleted unless you call `prune`. An acquire whose conflicting reservation is abandoned or pruned before it can be read now retries as a fresh acquire instead of failing (it used to fail with an error on every database).
