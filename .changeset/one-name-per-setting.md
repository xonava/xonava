---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Settings follow one rule everywhere. The runtime takes `defaults` (cache, rate limit, pagination, query limits, includes) for all entities; an entity overrides each value, and a `CRUD()` call its pagination. `describeSettings(entity, runtime)` prints every resolved value and where it came from, with the flag and the quota of each route. `createApplication()` takes the same `defaults` and shows them in the API document. Unknown names and values outside the range are refused at startup, with the allowed range in the message. The new page `docs/reference/settings.md` lists every setting with default, range and place; it is written from the source code, and `verify` refuses a number that is neither a setting nor fixed for a stated reason.

New settings: runtime `defaults`; `pageSize` and `maxPageSize` for offset lists; `queryLimits.maxSortJsonBytes` and `maxFilterJsonBytes` from the runtime; live `limits.maxHeldSignals`; `connectTimeoutMs`, `baseDelayMs` and `maxDelayMs` of the PostgreSQL live bus; `baseDelayMs` and `maxDelayMs` of the worker thread pool.

Fixed: a raised `queryLimits.maxPredicateDepth`, `maxPredicateNodes`, `maxInValues` or `maxSearchBytes` had no effect, because the filter parser and the repository still enforced the defaults. The OpenAPI document of a public list now states its own `maxSortFields`.

Breaking, old name to new name:

- `CacheServiceConfig.defaultTtlMs` to `ttlMs`
- custom write `validation.bodyMaxBytes` to `maxBodyBytes` of `defineMutation()`, at most 64 MiB
- entity `queryLimits.maxOffset` to `pagination.maxOffset`
- live `limits`: `connections` to `maxConnections`, `connectionsPerPrincipal` to `maxConnectionsPerPrincipal`, `subscriptionsPerConnection` to `maxSubscriptionsPerConnection`, `inboundBytes` to `maxInboundBytes`, `inboundMessagesPer10s` to `maxInboundMessagesPer10s`, `outboundBytes` to `maxOutboundBytes`
- webhook receiver and verifier `toleranceSeconds` to `toleranceMs`, `DEFAULT_WEBHOOK_TOLERANCE_SECONDS` to `DEFAULT_WEBHOOK_TOLERANCE_MS`, and `overlapSeconds` to `overlapMs` in the body of the secret rotation
- `createDrizzleMySqlPersistenceProvider({ maxPageSize })` to `limits.maxPageSize`

Breaking, stricter checks: `CacheService`, `createWebhookReceiver` and `createDrizzleMySqlPersistenceProvider` refuse an unknown option, so an old name cannot silently leave the default in force; unknown rate-limit keys, unknown webhook policy and execution budget keys, and values above a new hard maximum are refused (among them live limits and timings, webhook policy and receiver, `maxBodyBytes` of the Node adapter 1 GiB, `maxNestingDepth` 64, `maxDurationMs` one day, D1 `maxRetries` 1000, full-text `maxResults` 10 000 and `maxQueryBytes` 65 536, audit `conflictRetries` 100); the webhook `backoffMultiplier` is a whole number. Too many `searchableColumns` are refused by `CRUD()` instead of `defineEntity()`, because the runtime can raise the limit. Several refusal messages have new words.

Values that were ignored, cut off or failed late are now refused at once: `maxAttempts` (1 to 1000) and `timeoutMs` of the bulk jobs, `retry.backoffMs` above seven days, `findPending({ limit })` outside 1 to 10 000, `drainPendingInvalidations({ limit })` above 100, `exportAuditChain({ pageSize })` below 1, a delivery `leaseMs` above 15 minutes before the claim, and on PostgreSQL a transaction `timeoutMs` that is not a whole number from 1 to 2 147 483 647, as on MySQL.

Removed option: `debug` of `CacheService`, which had no effect.

Removed exports: `assertEntityQueryLimits`, `assertOffsetPaginationSettings`, `resolveLiveSettings`, `DEFAULT_MAX_FILTER_VALUE_BYTES`, `DEFAULT_MAX_SORT_KEYS`.
