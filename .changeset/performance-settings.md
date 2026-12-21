---
"@xonava/core": minor
"@xonava/adapters": minor
---

Performance settings. Every hard-coded limit the 0.9 audit named that bounds cost is now a setting whose default is today's value, so nothing changes unless you set one. Each is validated when the entity, operation, store or adapter is built, and a bad value fails with a `Fix:` message. One reference table lists every performance setting, its default, where it is set and what it bounds: `docs/reference/performance-settings.md`.

- `includeLimits.keysPerQuery` and `includeLimits.pageSize` (default and ceiling 100, the repository's own limits) shrink the batched include lookups.
- `audit.valueLimits: { maxNodes, maxDepth }` on an entity or an operation (defaults 10 000 and 64, ceilings 100 000 and 256) bounds how much of a before or after value an audit record keeps. `@xonava/core/events` exports `AuditValueLimits`, `ResolvedAuditValueLimits`, `resolveAuditValueLimits`, `sanitizeAuditValue` and the two ceilings; `defaultAuditSanitizer` and `classifyAuditValue` take an optional limits argument.
- A read-model plan takes `maxIndexedRows` (default and ceiling 250 000).
- `deadLetterSweepLimit` (default 100, 1 to 1000) on the PostgreSQL, MySQL and D1 job stores; `deliveryCheckConcurrency` (default 16, 1 to 256) on outbox table retention; `sweepBatch` (default 32, 1 to 10 000) on `InMemoryCacheAdapter` and `InMemoryRateLimitStore`; `maxTagMembers` (default 1 000, 1 to 100 000) on `KvCacheAdapter`.
- The dispatcher, workflow and dispatch-loop settings added earlier in 0.9 now fail with a `Fix:` message too.

Nothing to change when upgrading. Limits that stay fixed on purpose (canonical JSON, cache key limits, authorization snapshot caps) are listed with the reason in the reference.
