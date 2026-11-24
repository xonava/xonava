---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Remove the durable-execution and operation compatibility paths that 0.4.x deprecated.

**Before upgrading, backfill execution authority for every job, workflow instance and schedule row written before 0.4.3 (rows whose `authority` column is `NULL`): from 0.5.0 they are never run. See [Jobs and schedules](docs/KNOWN-LIMITATIONS.md#jobs-and-schedules) in the known limitations for how to count and drain them.** Dispatchers keep leaving such rows pending and untouched and report their count on every dispatch, so nothing is lost, but nothing runs until the column is backfilled from a trusted source or the work is re-enqueued from a trusted operation.

- `JobStore.start` and `JobStore.capabilities` (`@xonava/core/execution`) are required, and `JobStoreCapabilities.reserveStart` is always `true`. A store that counts the attempt at claim time is no longer supported: `dispatchDueJobs` refuses a store without `start`, or without `capabilities.reserveStart: true`, with a `ConfigurationError` before it claims anything. Implement `start` as the reserve/start port describes (`claimDue` returns `reserved: true` jobs and `start` counts the attempt); the shipped PostgreSQL, MySQL and D1 stores already do. `runJobStoreConcurrencyContractTests` (`@xonava/testing`) now requires a store that reserves on claim.
- `legacyAuthority` on `dispatchDueJobs` and `dispatchWorkflows`, `LegacyExecutionAuthorityOptIn` (`@xonava/core/security`) and the `legacy-system` authority source are removed, and `resolveRunAuthority` no longer takes `legacy` or `now`. A record without stored authority is never claimed or run; one that reaches a worker anyway is dead-lettered (jobs) or failed (workflows) with `AUTHORITY_MISSING` and reported in the dispatch result. Backfill the `authority` column (or re-enqueue the work) instead of opting in.
- `execution: { kind: "retryable-transaction" }` is removed, together with `RetryableTransactionExecution`, `RetryableMutationOperationDefinition` and `RetryableOperationContext` (`@xonava/core/operation`). A definition that still declares it fails validation with a `ConfigurationError` naming the replacement: declare `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on } }` instead. Unlike the removed mode, `retry` replays only failures whose `classification` is listed in `on` (`deadlock`, `serialization_failure`, `lock_timeout`); an unclassified `RetryablePersistenceError` is no longer retried, and `execute` receives the full mutation context.
