---
"@xonava/core": patch
"@xonava/adapters": patch
---

Job retention. New `JobRetentionPort`, `JobProgressRetentionPort`, `validateJobPrune`, `TERMINAL_JOB_STATUSES` and `MIN_JOB_RETENTION_MS` (one day) in `@xonava/core/execution`. The PostgreSQL, MySQL and D1 job stores implement `prune({ completedTtlMs, limit })`: it deletes terminal jobs whose `completedAt` is older than `completedTtlMs` by the database clock, with their execution history, and sweeps a bounded number of history rows whose job is gone. The PostgreSQL and MySQL progress stores implement `prune({ limit })` for progress rows whose job is missing or terminal; the PostgreSQL progress store takes a `statusColumn` option. Pending, retrying and running jobs are never deleted, and nothing is deleted unless you call `prune`. A pruned job no longer deduplicates its idempotency key.
