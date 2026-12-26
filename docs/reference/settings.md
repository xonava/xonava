# Settings

This page lists every setting of the framework: its default, the values it accepts, and where you set it.
You do not have to set any of them. Each default is a safe start for a small application.

The most used settings belong to lists, caches and rate limits. Set them once for all entities, and again only where one entity differs:

```ts
const runtime = {
  ...services,
  defaults: {
    pagination: { pageSize: 25 },
    cache: { ttlMs: 60_000 },
    queryLimits: { maxInValues: 200 },
  },
}

const orders = defineEntity({ ...orderDefinition, pagination: { pageSize: 50 } })
```

Every list now has 25 rows per page. The list of orders has 50.

## Which value wins

The nearest place wins, for each setting on its own:

1. the default of the framework
2. `defaults` of the runtime
3. the entity or the operation
4. the call

A name that does not exist is refused when the application starts. So is a value outside the range. The message says which values are allowed.

A name means the same everywhere. `…Ms` is a time in milliseconds, `…Bytes` is a size in bytes, and `max…` is a limit.
In the tables, the default "none" means that you must choose a value, or that the setting is off until you do.

`describeSettings()` shows what an entity really uses, and where each value comes from:

```ts
import { describeSettings } from "@xonava/core/entity"

describeSettings(orders, runtime).pagination.pageSize // { value: 50, origin: "declaration" }
```

<!-- settings: written by scripts/verification/settings.mjs --write -->

## Lists and queries

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `pageSize` | 10 | 1 to 100 | `pagination` of the entity, `defaults.pagination` of the runtime, `pagination` of `CRUD()` | Rows of a page when the request names no size. |
| `maxPageSize` | 100 | 1 to 100 | `pagination` of the entity, `defaults.pagination` of the runtime, `pagination` of `CRUD()` | The largest page a request may ask for. A larger one is refused with 400. |
| `total` | `"bounded"` | `"exact"`, `"bounded"`, `"none"` | `pagination` of the entity, `defaults.pagination` of the runtime, `pagination` of `CRUD()` | What a page reports as its total. `"bounded"` counts at most `totalCap` rows and sets `rowCountCapped` when more match; `"exact"` counts every match; `"none"` runs no count and reports `pageInfo.hasNextPage` instead of `rowCount`. |
| `totalCap` | 10 000 | 1 to 10 000 000 | `pagination` of the entity, `defaults.pagination` of the runtime, `pagination` of `CRUD()` | The most rows a bounded total counts. |
| `maxOffset` | 10 000 | 0 to 100 000 000 | `pagination` of the entity, `defaults.pagination` of the runtime, `pagination` of `CRUD()` | The deepest offset, in rows, a page may start at; deeper pages are refused and must use a cursor. |
| `pageSize` | 10 | 1 to 100 | `pagination` of the entity with `mode: "cursor"`, `defaults.pagination` of the runtime | Rows of a page when the request names no size. |
| `maxPageSize` | 100 | 1 to 100 | `pagination` of the entity with `mode: "cursor"`, `defaults.pagination` of the runtime | The largest page a request may ask for. A larger one is refused with 400. |
| `maxCursorBytes` | 8 192 (8 KiB) | 1 to 32 768 (32 KiB) | `pagination` of the entity with `mode: "cursor"`, `defaults.pagination` of the runtime | The largest cursor payload, in bytes. |
| `cursorTtlMs` | none | 1 to 31 536 000 000 (365 d) | `pagination` of the entity with `mode: "cursor"`, `defaults.pagination` of the runtime | Opt-in cursor lifetime in milliseconds: issued cursors then carry an integrity-protected expiry. |
| `maxPredicateDepth` | 5 | 1 to 64 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | How deep the groups of a filter may nest. |
| `maxPredicateNodes` | 50 | 1 to 10 000 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Conditions and groups in one filter. |
| `maxOrBranches` | 20 | 1 to 10 000 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Alternatives in one "or" group. |
| `maxInValues` | 100 | 1 to 10 000 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Values in one "in" list. |
| `maxSortFields` | 3 | 1 to 16 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Fields a list may be sorted by at once. |
| `maxProjectionFields` | 50 | 1 to 1 000 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Fields one query may read. |
| `maxSearchBytes` | 4 096 (4 KiB) | 1 to 65 536 (64 KiB) | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | The longest search text, in UTF-8 bytes. |
| `maxSearchableColumns` | 3 | 1 to 100 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | Columns one search looks in. More make every search slower. |
| `minSearchChars` | 2 | 1 to 100 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | The shortest search text a list accepts, in characters. |
| `maxFilterJsonBytes` | 65 536 (64 KiB) | 1 to 65 536 (64 KiB) | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | The longest `filters` parameter, in UTF-8 bytes. |
| `maxSortJsonBytes` | 65 536 (64 KiB) | 1 to 65 536 (64 KiB) | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | The longest `sorting` parameter, in UTF-8 bytes. |
| `maxCount` | none | 1 to 1 000 000 000 | `queryLimits` of the entity, `defaults.queryLimits` of the runtime | A list whose filter matches more rows than this is refused. |
| `maxDepth` | 2 | 1 to 4 | `includes.budget` of the entity, `defaults.includes` of the runtime | Longest include path, counted in relations (`author.organization` is 2). |
| `maxRelations` | 5 | 1 to 16 | `includes.budget` of the entity, `defaults.includes` of the runtime | Relations (tree nodes) one request may include. |
| `maxQueries` | 8 | 1 to 32 | `includes.budget` of the entity, `defaults.includes` of the runtime | Batched lookups (one per key chunk and result page) one request may run across the tree. |
| `maxFanout` | 50 | 1 to 1 000 | `includes.budget` of the entity, `defaults.includes` of the runtime | Related rows one parent row may have through a one-to-many relation. |
| `maxRows` | 500 | 1 to 10 000 | `includes.budget` of the entity, `defaults.includes` of the runtime | Related rows one request may read across the tree; every row the repository returns counts. |
| `concurrency` | 1 | 1 to 8 | `includes.budget` of the entity, `defaults.includes` of the runtime | Sibling relations of one level read at the same time, at most this many. 1 (the default) reads them one after another, as before. More only helps over a pool with spare connections: inside one transaction the statements still run in turn. The query and row budgets above hold exactly either way. |
| `keysPerQuery` | 100 | 1 to 100 | `includes.budget` of the entity, `defaults.includes` of the runtime | Keys in one batched lookup (the `in` list). Lowering it sends smaller statements and more of them. The ceiling is the repository's `in` limit, which is also the default. |
| `pageSize` | 100 | 1 to 100 | `includes.budget` of the entity, `defaults.includes` of the runtime | Related rows in one page of one lookup. Lowering it reads smaller pages and more of them. The ceiling is the repository's page size, which is also the default. |
| `maxRows` | 100 | 1 to 10 000 | `defineRead()` | The most items any list in the answer may hold. More is an error, never a shortened answer. |
| `pageSize` | 20 | 1 or more | a direct call of `repository.findMany()` | Rows read at a time. |
| `maxResults` | 100 | 1 to 10 000 | the full-text search port | Most hits one search returns. |
| `maxQueryBytes` | 4 096 (4 KiB) | 1 to 65 536 (64 KiB) | the full-text search port | The longest search text, in UTF-8 bytes. |
| `timeoutMs` | 30 000 (30 s) | 1 to 300 000 (5 min) | `executeReadModel()` | How long the work may take before it is stopped. |
| `minRows` | 1 000 | 1 to 1 000 000 000 | the query explain command | Tables with fewer rows are reported as too small to judge. |
| `minRows` | 1 000 | 1 to 1 000 000 000 | the query explain command for recorded shapes | Tables with fewer rows are reported as too small to judge. |
| `maxShapes` | 500 | 1 or more | `createQueryMonitor()` | How many (scope, shape) pairs are kept; further ones are only counted, in `overflow`. |
| `repeatedThreshold` | 10 | 1 or more | `createQueryMonitor()` | How often one request may run the same statement before the report names it. |
| `maxLagMs` | none | up to 604 800 000 (7 d) | `consistency` of a read | How far behind a replica may be for this read. |
| `abacProjection` | `"pushdown"` | `"pushdown"`, `"full"` | `list` of the entity | `"pushdown"` (the default): a request with `fields` reads only the columns it needs. `"full"`: every column is read, as in 0.9. |
| `maxRows` | not set | 1 or more | `deleteWhere()` | `deleteWhere` only: delete at most this many matching rows in the call (a positive safe integer; anything else is refused). `deletedCount` tells the caller whether to call again: a count below `maxRows` means nothing matching is left. Absent, the call deletes every match, as before. |

## Cache

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `ttlMs` | none | 1 to 31 536 000 000 (365 d) | `cache` of the entity, `defaults.cache` of the runtime | How long an answer is served, in milliseconds. |
| `maxEntryBytes` | none | 1 to 1 073 741 824 (1 GiB) | `cache` of the entity, `defaults.cache` of the runtime | An answer larger than this many UTF-8 bytes as JSON is returned and not stored. |
| `ttlMs` | 120 000 (2 min) | 1 or more | `new CacheService()` | How long a value stays when the call that writes it does not say. |
| `maxInFlight` | 1 000 | 1 or more | `new CacheService()` | Maximum unresolved, distinct resolver calls retained by this service. New misses fail before invoking the resolver. |
| `maxEntries` | 10 000 | 1 or more | `new InMemoryCacheAdapter()` | Upper bound on stored values. When full, the least recently used entry is evicted (Map insertion order; reads and writes refresh recency). |
| `maxRateLimitEntries` | 10 000 | 1 or more | `new InMemoryCacheAdapter()` | Entry bound for rate-limit buckets (keys built by `buildKey("rate", ...)`), which live in their own namespace so a flood of caller-chosen bucket keys cannot evict cached pages. |
| `maxNonceEntries` | 10 000 | 1 or more | `new InMemoryCacheAdapter()` | Entry bound for key nonces, which also have their own namespace. |
| `sweepBatch` | 32 | 1 to 10 000 | `new InMemoryCacheAdapter()` | Expired entries removed by one call's amortized sweep. Larger clears expired entries sooner and costs more on that call. |
| `maxBytes` | not set | 1 or more | `new InMemoryCacheAdapter()` | Bound on the encoded size of the cached pages namespace in UTF-16 code units. The least recently used pages are evicted until a new one fits. Unset means no byte bound. |
| `maxEntryBytes` | not set | 1 or more | `new InMemoryCacheAdapter()` | A value whose encoded size exceeds this is not stored (and any older value under its key is dropped). Unset means no bound. |
| `maxTagMembers` | 1 000 | 1 to 100 000 | `new KvCacheAdapter()` | Members kept per tag list. A longer list invalidates more entries by tag and makes each fill write a larger list. |
| `maxEntries` | 64 | 1 or more | `createAbacBundleCache()` | Most bundles kept; the least recently used is dropped first. |

## Rate limits and quotas

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxBuckets` | 100 000 | 1 or more | `new InMemoryRateLimitStore()` | Upper bound on live buckets. Expired buckets are removed opportunistically with a bounded sweep on every call. When the store is full and no expired bucket is found, a NEW key fails closed with UnavailableError (existing keys keep counting) so the core rate-limit failure policy decides. Evicting a live bucket instead would only make the limit more permissive for the evicted key, which an attacker rotating keys could exploit. |
| `sweepBatch` | 32 | 1 to 10 000 | `new InMemoryRateLimitStore()` | Expired entries removed by one call's amortized sweep. Larger clears expired entries sooner and costs more on that call. |
| `receiptTtlMs` | 86 400 000 (1 d) | 0 or more | `createInMemoryQuotaStore()` | How long after its window an idempotency key is remembered. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a quota store | Rows deleted at most by this call. |

## HTTP

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxBodyBytes` | 1 048 576 (1 MiB) | 0 to 1 073 741 824 (1 GiB) | the Node HTTP adapter | The largest request body that is read. A larger one is refused. |
| `streamIdleTimeoutMs` | 60 000 (1 min) | 1 to 2 147 483 647 | `createOverloadProtection()` | A response body whose client takes no chunk for this long is cancelled and its slot released. Restarted by every chunk, so a long stream that keeps moving completes. |
| `maxInFlight` | required | 1 or more | `createOverloadProtection()` | Requests this process works on at once. Further requests are refused, not queued. |
| `forceExitMs` | 2 000 (2 s) | 0 to 2 147 483 647 | `installShutdownSignals()` | How long after a second signal the process is ended, whatever is still running. |
| `exitAfterMs` | 10 000 (10 s) | 0 to 2 147 483 647 | `installShutdownSignals()` | How long after the report the process may take to exit by itself before it is ended. A handle the application left open (a pool not listed in `close`) would otherwise keep it alive. |
| `maxBodyBytes` | 1 048 576 (1 MiB) | 1 to 67 108 864 (64 MiB) | `defineMutation()` | The largest request body, in bytes. |
| `offStatus` | 404 | 404 or 403 | `flag` of an entity, a read or a mutation | The status a caller gets while the flag is off. |
| `failureMode` | `"fail-closed"` | `"fail-closed"`, `"fail-open"` | `flag` of an entity, a read or a mutation | What counts when the flag cannot be read. `fail-closed` (the default) is off, `fail-open` is on. |
| `amount` | 1 | 1 or more | `quota` of an entity, a read or a mutation | Units one request uses. |
| `per` | `"scope"` | `"scope"`, `"principal"` | `quota` of an entity, a read or a mutation | Who shares the units: everyone in the scope, such as the tenant (`"scope"`, the default), or each principal alone. |

## Operations and transactions

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxNestingDepth` | 8 | 1 to 64 | `executionBudget` of the operation context | How deep nested operations and savepoints may go. |
| `maxDurationMs` | 30 000 (30 s) | 1 to 86 400 000 (1 d) | `executionBudget` of the operation context | Time limit of one operation with everything nested in it, when the caller brings no deadline. |
| `initialMs` | 25 | 0 to 604 800 000 (7 d) | `transactionRetry.backoff` of an operation | The first wait before the operation runs again. |
| `maxMs` | 500 | 0 to 604 800 000 (7 d) | `transactionRetry.backoff` of an operation | The longest wait before the operation runs again. |
| `multiplier` | 2 | 1 to 10 | `transactionRetry.backoff` of an operation | Each further wait is this many times longer. |
| `maxDepth` | 64 | 1 to 256 | `audit.valueLimits` of an entity or an operation | How deep an audited value is kept; deeper parts are written as "[truncated]". |
| `maxNodes` | 10 000 | 1 to 100 000 | `audit.valueLimits` of an entity or an operation | Values, objects and lists kept of one audited value; the rest is written as "[truncated]". |
| `clockSkewToleranceMs` | 30 000 (30 s) | 0 to 300 000 (5 min) | the check of a stored authority | How far in the future an `issuedAt` may be, to absorb clock drift between the issuing host and this one. Expiry is never extended. |
| `maxAttempts` | none | up to 10 | `transactionRetry` of an operation | Total attempts including the first. Integer from 1 to 10. |
| `timeoutMs` | none | up to 2 147 483 647 | `runInTransaction()` | Upper bound for the whole transaction, in milliseconds. Providers that declare `capabilities.transactionTimeouts` MUST enforce it in the database (for example a statement or transaction timeout) and roll back when it is exceeded. The operation pipeline sets it from the remaining deadline. |

## Jobs and schedules

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `authorityGapCheckIntervalMs` | 300 000 (5 min) | 0 or more | the job dispatcher | How often the dispatcher checks for jobs waiting without a stored execution authority: on a worker's first tick, then at most once per interval. `0` checks on every tick. The check is a bounded existence probe, so its cost does not grow with the backlog. |
| `unknownDefinitionMaxDeferralMs` | 86 400 000 (1 d) | 0 or more | the job dispatcher | How long a job waits for a worker that knows its type before it is dead. |
| `releaseGraceMs` | 1 000 (1 s) | 0 to 60 000 (1 min) | the job dispatcher | After a stop: how long work gets to end before its claim is given back. |
| `concurrency` | 1 | 1 to `claimLimit` | the job dispatcher | Claimed jobs run at once within one tick. A claimed job's lease is re-fenced just before it starts, so keep `claimLimit` no larger than `concurrency` times what the lease can wait. |
| `claimLimit` | required | 1 to 100 | the job dispatcher | Rows one tick claims. |
| `maxAttempts` | 3 | 1 to 100 | `retry` of a delivery or a workflow step | Total attempts including the first one. |
| `initialDelayMs` | 1 000 (1 s) | 0 to 604 800 000 (7 d) | `retry` of a delivery or a workflow step | The first wait before a retry. |
| `backoffMultiplier` | 2 | 1 to 10 | `retry` of a delivery or a workflow step | Each further wait is this many times longer. |
| `maxDelayMs` | 60 000 (1 min) | 0 to 604 800 000 (7 d) | `retry` of a delivery or a workflow step | The longest wait before a retry. |
| `maxDelayMs` | 86 400 000 (1 d) | 0 or more | `retry` of a job or of a call to another service | Backoff ceiling applied when a policy sets no maxDelayMs. |
| `backoffMs` | 100 | 1 to 604 800 000 (7 d) | `retry` of a job or of a call to another service | Initial retry backoff when a retry policy sets no `backoffMs`. |
| `idleBackoffMultiplier` | 2 | 1 or more | `runDispatchLoop()` | The growth of the wait per idle tick. |
| `pollIntervalMs` | required | 1 to 2 147 483 647 | `runDispatchLoop()` | The wait after a tick that claimed work, in milliseconds. |
| `maxIdleIntervalMs` | `pollIntervalMs` | `pollIntervalMs` to 2 147 483 647 | `runDispatchLoop()` | The longest wait after consecutive idle ticks. Each idle tick multiplies the wait by `idleBackoffMultiplier` until it reaches this cap, and a tick that claims work returns it to `pollIntervalMs`. |
| `jitter` | 0 | 0 to 1 | `runDispatchLoop()` | Randomises each wait by up to this fraction either way, so workers started together drift apart. |
| `limit` | 1 000 | 1 to 10 000 | `collectQueueMetrics()` | Items counted per queue at most. |
| `limit` | 100 | 1 to 10 000 | `findPending()` of a job store | Rows one call reads or deletes at most. |
| `limit` | 100 | 1 to 10 000 | `findPending()` of a job store | Rows one call reads or deletes at most. |
| `limit` | 100 | 1 to 10 000 | `findPending()` of a job store | Rows one call reads or deletes at most. |
| `deadLetterSweepLimit` | 100 | 1 to 1 000 | the PostgreSQL and D1 job stores | Final-attempt jobs whose lease expired that one claim moves to dead_letter. A larger sweep clears a backlog faster and holds the claim longer. |
| `deadLetterSweepLimit` | 100 | 1 to 1 000 | the PostgreSQL and D1 job stores | Final-attempt jobs whose lease expired that one claim moves to dead_letter. A larger sweep clears a backlog faster and holds the claim longer. |
| `deadLetterSweepLimit` | 100 | 1 to 1 000 | the MySQL job store | Final-attempt jobs whose lease expired that one claim moves to dead_letter. A larger sweep clears a backlog faster and holds the claim longer. |
| `releaseGraceMs` | 1 000 (1 s) | 0 to 60 000 (1 min) | `materializeDueSchedules()` | After a stop: how long work gets to end before its claim is given back. |
| `limit` | 20 | 1 to 100 | `materializeDueSchedules()` | Schedules claimed in one call. |
| `leaseDurationMs` | 30 000 (30 s) | 1 to 2 147 483 647 | `materializeDueSchedules()` | How long a worker owns what it claimed before another worker may take it. It is renewed while the work runs. |
| `maxQueueAllOccurrences` | 50 | 1 or more | `materializeDueSchedules()` | Missed runs of one `queue_all` schedule that are caught up in one call. |
| `initialDelayMs` | 5 000 (5 s) | 1 or more | `failureBackoff` of `materializeDueSchedules()` | The first wait before a retry. |
| `maxDelayMs` | 900 000 (15 min) | 1 or more | `failureBackoff` of `materializeDueSchedules()` | The longest wait before a retry. |
| `drainTimeoutMs` | 20 000 (20 s) | 0 to 2 147 483 647 | `createShutdownCoordinator()` | How long running work and requests may take to finish. |
| `releaseTimeoutMs` | 5 000 (5 s) | 0 to 2 147 483 647 | `createShutdownCoordinator()` | How long interrupted work has to release its claims. |
| `flushTimeoutMs` | 5 000 (5 s) | 0 to 2 147 483 647 | `createShutdownCoordinator()` | How long open traces and metrics have to be sent at a stop. |
| `closeTimeoutMs` | 5 000 (5 s) | 0 to 2 147 483 647 | `createShutdownCoordinator()` | How long pools and sockets have to close. |

## Retention

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxBatchesPerPrune` | 10 | 1 to 10 000 | the retention runner | Batches per prune per run. |
| `maxDurationMsPerPrune` | 30 000 | 1 or more | the retention runner | Wall-clock budget per prune per run, checked between batches. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a job store | Jobs deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a job progress store | Rows deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of an audit store | Records deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of an outbox store | Records deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of an inbox store | Records deleted at most by this call. |
| `processedTtlMs` | none | 604 800 000 (7 d) or more | `prune()` of an inbox store | How long a processed message is remembered, so that a repeat is still seen as one. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of the outbox table | Old rows examined at most by this call, oldest first. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of an idempotency store | Rows deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a sequence store | Rows deleted at most by this call. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a history store | Revision and snapshot rows deleted at most by this call. |
| `olderThanMs` | none | 86 400 000 (1 d) or more | `prune()` of a history store | Only rows that ended longer ago than this are deleted. |
| `limit` | 1 000 | 1 to 10 000 | `pruneInstances()` of a workflow store | Instances deleted at most by this call. |
| `olderThanMs` | none | 86 400 000 (1 d) or more | `pruneInstances()` of a workflow store | Only rows that ended longer ago than this are deleted. |
| `limit` | 1 000 | 1 to 10 000 | `prune()` of a workflow store | Receipts deleted at most by this call. |
| `olderThanMs` | none | 86 400 000 (1 d) or more | `prune()` of a workflow store | Only rows that ended longer ago than this are deleted. |
| `limit` | 100 | 1 or more | `createBusinessRetentionPrunes()` | Rows one call reads or deletes at most. |
| `limit` | 500 | 1 to 10 000 | `retentionPrune()` of the webhook and the notification service | Rows one call reads or deletes at most. |
| `limit` | 500 | 1 to 10 000 | `retentionPrune()` of the webhook and the notification service | Rows one call reads or deletes at most. |
| `exportTtlMs` | 604 800 000 (7 d) | 1 to 2 592 000 000 (30 d) | `createGovernanceManagement()` | How long an export's objects live. |
| `keepPeriods` | none | 2 or more | `sequenceRetentionPrune()` | Counting periods that stay, the current one included. |

## Workflows

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `authorityGapCheckIntervalMs` | 300 000 (5 min) | 0 or more | the workflow dispatcher | How often a worker looks for work that waits without a stored execution authority. 0 looks on every tick. |
| `releaseGraceMs` | 1 000 (1 s) | 0 to 60 000 (1 min) | the workflow dispatcher | After a stop: how long work gets to end before its claim is given back. |
| `stepTimeoutMs` | 30 000 (30 s) | 1 to 300 000 (5 min) | the workflow dispatcher | How long one step may run before it is stopped. |
| `cancellationGraceMs` | 5 000 (5 s) | 0 to 60 000 (1 min) | the workflow dispatcher | How long a timed-out step may take to honour cancellation before it is treated as stalled. |
| `claimLimit` | none | up to 100 | the workflow dispatcher | Rows one tick claims. |
| `concurrency` | 1 | 1 to `claimLimit` | the workflow dispatcher | Claims executed concurrently within one batch. |
| `maxDepth` | 4 | 1 to 16 | `childWorkflows` of the workflow dispatcher | How deep children may start children of their own. |
| `maxChildrenPerParent` | 32 | 1 to 1 000 | `childWorkflows` of the workflow dispatcher | Children one parent may have over its whole life. |
| `maxTreeSize` | 256 | 1 to 10 000 | `childWorkflows` of the workflow dispatcher | Workflows below one root, all levels together. |
| `settleLimit` | 50 | 1 to 1 000 | `childWorkflows` of the workflow dispatcher | Ended children settled per dispatch tick. |
| `settleConcurrency` | none | up to 64 | `childWorkflows` of the workflow dispatcher | Parents settled at once within a tick. One parent's children are always settled in order. |

## Events and webhooks

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `releaseGraceMs` | 1 000 (1 s) | 0 to 60 000 (1 min) | `deliverOutboxMessage()` | After a stop: how long work gets to end before its claim is given back. |
| `leaseMs` | none | up to 900 000 (15 min) | `deliverOutboxMessage()` | How long a worker owns the message before another worker may take it. |
| `releaseGraceMs` | 1 000 (1 s) | 0 to 60 000 (1 min) | `consumeInboxMessage()` | After a stop: how long work gets to end before its claim is given back. |
| `leaseMs` | none | up to 900 000 (15 min) | `consumeInboxMessage()` | How long a worker owns the message before another worker may take it. |
| `maxAttempts` | 8 | 1 to 20 | `policy` of the webhook service | How often one delivery is tried before it counts as dead. |
| `delayMs` | 5 000 (5 s) | 1 to 604 800 000 (7 d) | `policy` of the webhook service | The first wait before a retry. |
| `backoffMultiplier` | 4 | 1 to 100 | `policy` of the webhook service | Each further wait is this many times longer. |
| `maxDelayMs` | 21 600 000 (6 h) | 1 to 604 800 000 (7 d) | `policy` of the webhook service | The longest wait before a retry. |
| `maxRetryAfterMs` | 3 600 000 (1 h) | 1 to 604 800 000 (7 d) | `policy` of the webhook service | The longest `Retry-After` of a receiver that is honoured. |
| `autoPauseAfter` | 20 | 1 to 10 000 | `policy` of the webhook service | Failed attempts in a row that pause an endpoint. |
| `timeoutMs` | 15 000 (15 s) | 1 to 600 000 (10 min) | `policy` of the webhook service | Time limit of one attempt. |
| `maxEndpointsPerTenant` | 20 | 1 to 100 | `policy` of the webhook service | Endpoints one tenant may have. |
| `maxBodyBytes` | 262 144 (256 KiB) | 1 to 67 108 864 (64 MiB) | `createWebhookReceiver()` | The largest request body that is read. A larger one is refused. |
| `toleranceMs` | 300 000 (5 min) | 1 000 to 86 400 000 (1 d) | `createWebhookReceiver()` | How far the time of a message may be from now. An older message may be a replay and is refused. |
| `deliveryCheckConcurrency` | 16 | 1 to 256 | the outbox table store | Without `getMany`, delivery checks that run at the same time. A store with `getMany` ignores it. |
| `pageSize` | 100 | 1 to 200 | `activateOutboxSealing()` | Rows read at a time. |

## Live updates

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxConnections` | 10 000 | 1 to 1 000 000 | `limits` of a live endpoint | Connections of this process (of this object, on Cloudflare), those being opened included. |
| `maxConnectionsPerPrincipal` | 20 | 1 to 1 000 000 | `limits` of a live endpoint | Connections of one caller in one scope. |
| `maxSubscriptionsPerConnection` | 100 | 1 to 10 000 | `limits` of a live endpoint | Subscriptions of one connection, those being authorized included. |
| `maxInboundBytes` | 4 096 (4 KiB) | 256 to 1 048 576 (1 MiB) | `limits` of a live endpoint | UTF-8 bytes of one message from a client. |
| `maxInboundMessagesPer10s` | 200 | 1 to 100 000 | `limits` of a live endpoint | Messages a client may send per 10 seconds. The same number may arrive at once. |
| `idleMs` | 90 000 (90 s) | 1 000 to 86 400 000 (1 d) | `limits` of a live endpoint | A connection from which nothing arrived for this long is closed. |
| `maxOutboundBytes` | 262 144 (256 KiB) | 1 024 to 67 108 864 (64 MiB) | `limits` of a live endpoint | Bytes that may wait for a slow client before it is closed. |
| `maxHeldSignals` | 256 | 1 to 10 000 | `limits` of a live endpoint | Signals one connection may have waiting while they are grouped or access is checked again. Above it the client is told to read everything again. |
| `recheckMs` | 60 000 (1 min) | 1 000 to 86 400 000 (1 d) | `timings` of a live endpoint | The longest time between two checks of a connection. |
| `checkTimeoutMs` | 10 000 (10 s) | 10 to 600 000 (10 min) | `timings` of a live endpoint | The time limit of one check: resolving the caller and authorizing every subscription. |
| `checkConcurrency` | 16 | 1 to 1 000 | `timings` of a live endpoint | Checks running at once. |
| `coalesceMs` | 50 | 0 to 10 000 (10 s) | `timings` of a live endpoint | Equal signals within this time are sent once. 0 sends each at once. |
| `closeTimeoutMs` | 5 000 (5 s) | 1 to 600 000 (10 min) | the live endpoint for Node.js | How long a client has to answer a close before its socket is destroyed. |
| `heartbeatMs` | 30 000 (30 s) | 1 000 to 3 600 000 (1 h) | the PostgreSQL live bus | How often the listening connection is tested, so that a silently lost one is noticed. |
| `connectTimeoutMs` | 10 000 (10 s) | 100 to 600 000 (10 min) | the PostgreSQL live bus | The time limit of connecting, of `LISTEN` and of one heartbeat. |
| `baseDelayMs` | 250 | 10 to 60 000 (1 min) | the PostgreSQL live bus | The wait before the first try to connect again. It doubles with each failure. |
| `maxDelayMs` | 30 000 (30 s) | 100 to 3 600 000 (1 h) | the PostgreSQL live bus | The longest wait before another try to connect. |
| `baseDelayMs` | 1 000 (1 s) | 1 to 2 147 483 647 | `createLiveClient()` | The wait before attempt n is random between 0 and `baseDelayMs * 2^n`, at most `maxDelayMs`. |
| `maxDelayMs` | 30 000 (30 s) | 1 to 2 147 483 647 | `createLiveClient()` | The longest wait before the client connects again. |
| `connectTimeoutMs` | 15 000 (15 s) | 1 to 2 147 483 647 | `createLiveClient()` | How long a connection may take until the server is ready. |
| `gapSpreadMs` | 1 000 (1 s) | 0 to 2 147 483 647 | `createLiveClient()` | Every client gets a gap at once, so each reports it after a random time up to this. |
| `minIntervalMs` | 0 | 0 to 2 147 483 647 | `createLiveClient()` | The default of `minIntervalMs` in `subscribe`. |

## Audit

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `cacheMs` | 300 000 (5 min) | 0 or more | `createAuditKeyring()` | How long a resolved key is reused when the provider gives no expiry. |
| `pageSize` | 500 | 1 or more | `verifyAuditChain()` | Rows read at a time. |
| `batchSize` | 50 | 1 to 1 000 | `chainAuditRecords()` | Records linked per atomic step. |
| `limit` | 10 000 | 1 or more | `chainAuditRecords()` | Stops after this many linked records in one run. |
| `conflictRetries` | 5 | 0 to 100 | `chainAuditRecords()` | Retries after losing a race to another chainer. |
| `pageSize` | 500 | 1 or more | `exportAuditChain()` | Rows read at a time. |
| `pageSize` | 100 | 1 or more | `activateAuditChain()` | Rows read at a time. |

## Approvals, notifications and machine keys

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `pageSize` | 25 | 1 to 100 | the list of approvals | Rows read at a time. |
| `maxPayloadBytes` | 65 536 (64 KiB) | 1 to 1 000 000 | `createApprovalService()` | Largest stored input, in bytes of canonical JSON. |
| `retentionDays` | 90 | 1 to 3 650 | `createNotifications()` | How long a notification is kept when its definition does not say. |
| `unreadCountLimit` | 99 | 1 to 1 000 | `createNotifications()` | The highest exact unread count. |
| `lastUsedIntervalMs` | 60 000 (1 min) | 0 or more | `createMachineIdentity()` | `lastUsedAt` is written at most this often per key. |
| `maxRotationOverlapMs` | 86 400 000 (1 d) | 0 to 2 592 000 000 (30 d) | `createMachineIdentity()` | Longest a predecessor may live after a rotation. |
| `limit` | 50 | 1 to 100 | `listAccounts()` of `createMachineIdentity()` | Rows one call reads or deletes at most. |
| `limit` | 50 | 1 to 100 | `listKeys()` of `createMachineIdentity()` | Rows one call reads or deletes at most. |
| `limit` | 50 | 1 to 100 | `pruneKeys()` of `createMachineIdentity()` | Rows one call reads or deletes at most. |
| `maxRevisions` | 10 000 | 1 or more | `reconstructAsOf()` | Changes replayed at most. With more the state is refused, not guessed. |
| `pageSize` | 250 | 1 or more | `reconstructAsOf()` | Rows read at a time. |
| `requiredApprovals` | none | up to 10 | `approval` of an operation | An integer from 1 to 10, or a function of the validated input. Computed and stored when proposing. |

## Bulk import and export

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `maxBytes` | 104 857 600 (100 MiB) | 1 to 4 294 967 296 (4 GiB) | `import` of a bulk definition | The largest file that is read. |
| `maxRowBytes` | 65 536 (64 KiB) | 1 to 1 048 576 (1 MiB) | `import` of a bulk definition | The largest row that is read. |
| `maxErrors` | 500 | 1 to 800 | `import` of a bulk definition | Row errors kept for the report; more are only counted. |
| `uploadLifetimeMs` | 604 800 000 (7 d) | 1 to 2 592 000 000 (30 d) | `import` of a bulk definition | How long an uploaded file is kept when no import of it succeeds. |
| `maxRows` | none | up to 1 000 000 | `import` of a bulk definition | Rows one run may have. |
| `batchSize` | none | up to 500 | `import` of a bulk definition | Rows between two checks of the requester's rights and of cancellation. |
| `partRows` | 5 000 | 1 to 100 000 | `export` of a bulk definition | Rows of one part file, at least. Raised so that an export never has more than `MAX_BULK_PARTS` parts. |
| `lifetimeMs` | 86 400 000 (1 d) | 1 to 2 592 000 000 (30 d) | `export` of a bulk definition | How long the files stay downloadable. |
| `maxRows` | none | up to 1 000 000 | `export` of a bulk definition | Rows one run may have. |
| `timeoutMs` | 3 600 000 (1 h) | 1 to 2 147 483 647 | `bulk` of the runtime | How long the work may take before it is stopped. |
| `maxAttempts` | 5 | 1 to 1 000 | the import job | How often the work is tried, the first time included. |
| `timeoutMs` | 3 600 000 (1 h) | 1 to 2 147 483 647 | the import job | How long the work may take before it is stopped. |
| `maxAttempts` | 5 | 1 to 1 000 | the export job | How often the work is tried, the first time included. |
| `timeoutMs` | 3 600 000 (1 h) | 1 to 2 147 483 647 | the export job | How long the work may take before it is stopped. |
| `maxAttempts` | 20 | 1 to 1 000 | the cleanup job | How often the work is tried, the first time included. |
| `timeoutMs` | 3 600 000 (1 h) | 1 to 2 147 483 647 | the cleanup job | How long the work may take before it is stopped. |
| `pageSize` | 100 | 1 to 100 | `createBulkPorts()` | Rows of one export page request. |
| `maxUploadBytes` | 104 857 600 (100 MiB) | 1 or more | `createBulkRouteContracts()` | The default `import.maxBytes` of a bulk definition. |

## Command line and administration

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `defaultTimeoutMs` | 60 000 (1 min) | 1 to 86 400 000 (1 d) | the operations file of the CLI | Deadline of one action in milliseconds. A command line `--timeout` overrides it. |
| `timeoutMs` | 60 000 (1 min) | 1 to 86 400 000 (1 d) | `--timeout` of a CLI command | Deadline of this action in milliseconds. |
| `limit` | 50 | 1 to 200 | a list of an administration port | Page size of an operator listing when the caller names none. |
| `limit` | 50 | 1 to 200 | the job administration port | Page size. |
| `limit` | 50 | 1 to 200 | the workflow administration port | Page size. |
| `limit` | 50 | 1 to 200 | the outbox administration port | Page size. |
| `lockTimeoutMs` | 10 000 (10 s) | 0 to 600 000 (10 min) | writing the secrets file | How long to wait for another writer. |

## Databases and platforms

| Setting | Default | Range | Set on | What it does |
| --- | --- | --- | --- | --- |
| `limits.maxBindParams` | 100 | 1 or more | `limits` of the D1 persistence provider | Bound values in one statement. D1 itself allows 100. |
| `limits.maxStatementBytes` | 100 000 | 1 or more | `limits` of the D1 persistence provider | The longest SQL statement. D1 itself allows 100 000 bytes. |
| `limits.maxBatchItems` | 100 | 1 or more | `limits` of the D1 persistence provider | Statements in one atomic batch. |
| `limits.maxPageSize` | 100 | 1 or more | `limits` of the D1 persistence provider | The most rows one page may have. |
| `limits.maxPageSize` | 100 | 1 or more | `limits` of the PostgreSQL persistence provider | The most rows one page may have. |
| `maxRetries` | 16 | 1 to 1 000 | the D1 atomic record backend | Tries of one compare-and-swap before the write is refused as contended. |
| `lockTtlMs` | 600 000 (10 min) | 1 to 86 400 000 (1 d) | the D1 schema migrator | How long an apply lease lasts without renewal; it is renewed before every migration. |
| `leaseDurationMs` | 30 000 (30 s) | 1 to 86 400 000 (1 d) | `tryAcquire()` of an idempotency store | Reservation lifetime before a failed worker may be safely replaced. |
| `batchSize` | 500 | 1 to 5 000 | the move of old idempotency scopes | Rows read per batch. |
| `limit` | 100 | 1 to 100 | `drainPendingInvalidations()` | Rows one call reads or deletes at most. |
| `stopGraceMs` | 500 | 0 to 60 000 (1 min) | the Node.js worker thread pool | How long an aborted task has to stop before its thread is terminated. |
| `baseDelayMs` | 100 | 10 to 60 000 (1 min) | the Node.js worker thread pool | The wait before a thread that crashed twice in a row is replaced. It doubles with each further crash. |
| `maxDelayMs` | 30 000 (30 s) | 100 to 3 600 000 (1 h) | the Node.js worker thread pool | The longest wait before a crashed thread is replaced. |
| `timeoutMs` | 2 000 (2 s) | 1 to 604 800 000 (7 d) | `resilience` of a call to another service | How long the work may take before it is stopped. |
| `limits.maxPageSize` | 100 | 1 or more | `limits` of the MySQL persistence provider | The most rows one page may have. |
| `lagProbeTtlMs` | 0 | 0 or more | the replica lag ports | How long a lag reading may be reused, in milliseconds. 0 (the default) probes on every read, as before. A positive value shares one probe between the reads inside the window, and between reads that arrive while a probe is running. A reused reading is still safe for a bounded-stale read: it keeps its `observedAtMs`, and the read's lag check adds the time since then, so the lag it proves is never lower than the real one. |

<!-- settings: end -->

## Advanced

### Limits with a hard maximum

A setting whose name starts with `max` protects memory, time or the database. Many of them have a hard maximum: you can lower the limit, and raise it up to that value, but not remove it.

### Numbers that stay fixed

These numbers are not settings. The last column says why. The kinds are:

- **column width**: the shipped tables have no room for more.
- **wire format**: two programs, or two versions, must agree on it.
- **algorithm**: another value changes the speed a little, never the result, or it would break the method.
- **security bound**: it limits what a caller, a tenant or stored data can make the server do.
- **platform limit**: the database, the browser or the runtime refuses more.

<!-- guards: written by scripts/verification/settings.mjs --write -->

| Fixed number | Kind | Why it is fixed |
| --- | --- | --- |
| `MAX_JOB_ERROR_BYTES` 16 384 (16 KiB) | column width | The text of an error is cut to this; the full error is in the log. |
| `MAX_JOB_CHECKPOINT_BYTES` 65 536 (64 KiB) | column width | Every shipped store holds a checkpoint of this size. |
| `MAX_SCHEDULE_ID_BYTES` 100, `MAX_SCHEDULE_JOB_TYPE_BYTES` 100, `MAX_SCHEDULE_CRON_BYTES` 100, `MAX_SCHEDULE_TIMEZONE_BYTES` 100, `MAX_SCHEDULE_OWNER_BYTES` 100, `MAX_SCHEDULE_CALENDAR_KEY_BYTES` 100, `MAX_SCHEDULE_DESCRIPTION_BYTES` 255, `MAX_SCHEDULE_ERROR_LENGTH` 512, `MAX_DURABLE_JOB_TYPE_BYTES` 100, `MAX_DURABLE_IDEMPOTENCY_KEY_BYTES` 255, `MAX_DURABLE_CORRELATION_ID_BYTES` 100, `MAX_DURABLE_SCOPE_BYTES` 10, `MAX_DURABLE_WORKER_ID_BYTES` 100, `MAX_DURABLE_PARTITION_KEY_BYTES` 255, `MAX_SCHEDULE_FAILURE_COUNT` 2 147 483 647, `MAX_NAME` 255, `MAX_SUBJECT_TYPE` 128, `MAX_QUOTA_KEY_LENGTH` 200, `MAX_WEBHOOK_URL_LENGTH` 2 048, `MAX_ID_LENGTH` 255, `MAX_WORKFLOW_CHILD_KEY_LENGTH` 64, `MAX_WORKFLOW_CHILD_ID_BYTES` 100, `MAX_WORKFLOW_FAILURE_MESSAGE_LENGTH` 512, `MAX_SCOPE_KEY_BYTES` 100, `FAILURE_COUNT_INCREMENT_CEILING` 2 147 483 646, `MAX_IDEMPOTENCY_KEY_LENGTH` 255 | column width | The width of the column in the shipped tables. |
| `JOB_MAX_ATTEMPTS_FROM_DEFINITION` 2 147 483 647 | column width | The stored mark for "use the attempts of the job definition". |
| `MAX_DURABLE_EXECUTION_AUTHORITY_BYTES` 131 072 (128 KiB) | column width | Every shipped store holds an authority of this size. |
| `MAX_ATTEMPT_HISTORY` 20 | column width | A delivery keeps one line per attempt; the hard maximum of maxAttempts. |
| `MAX_WORKFLOW_DURABLE_BYTES` 65 536 (64 KiB) | column width | Every shipped store holds a workflow state of this size. |
| `GUARANTEE_CERTIFICATE_SET_SCHEMA_VERSION` 1, `AUDIT_CHAIN_VERSION` 1, `JOB_FINGERPRINT_VERSION` 5, `INVARIANT_MANIFEST_VERSION` 1, `ATOMIC_BATCH_COMMAND_VERSION` 1, `DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION` 1, `GUARANTEE_CERTIFICATION_SCHEMA_VERSION` 1, `WORKFLOW_MODEL_VERSION` 1, `GENERATOR_VERSION` 1, `QUERY_SHAPES_VERSION` 1 | wire format | Readers of stored or exported data check this version. |
| `QUOTE` 34 | wire format | The byte of a double quote in CSV. |
| `CR` 13 | wire format | The byte of a carriage return. |
| `LF` 10 | wire format | The byte of a line feed. |
| `MAX_CACHE_TAG_BYTES` 256 | wire format | The longest tag every shipped cache store can keep. |
| `MAX_LIVE_SCOPE_ID_LENGTH` 1 024, `MAX_LIVE_TOPIC_LENGTH` 512, `MAX_LIVE_KIND_LENGTH` 64, `MAX_LIVE_ID_LENGTH` 512, `MAX_LIVE_SUBSCRIPTION_ID_LENGTH` 64, `MAX_LIVE_PARAM_LENGTH` 256, `MAX_TOPIC_NAME_LENGTH` 64 | wire format | Part of the live protocol, which both ends must agree on. |
| `KEY_ID_BYTES` 12 | wire format | The part of a key that finds it; it is not secret. |
| `SECRET_CHARS` 43 | wire format | 32 bytes as base64url text. |
| `CANONICAL_JSON_LIMITS_V1.maxUtf8Bytes` 16 777 216 (16 MiB), `CANONICAL_JSON_LIMITS_V1.maxDepth` 64, `CANONICAL_JSON_LIMITS_V1.maxTotalNodes` 250 000, `CANONICAL_JSON_LIMITS_V1.maxObjectMembers` 100 000, `CANONICAL_JSON_LIMITS_V1.maxArrayItems` 100 000 (100 s), `CANONICAL_JSON_LIMITS_V1.maxStringUtf8Bytes` 8 388 608 (8 MiB), `CANONICAL_JSON_LIMITS_V1.maxPropertyNameUtf8Bytes` 1 024 (1 KiB) | wire format | Every language that reads canonical JSON must refuse the same text. |
| `ENTITY_VERSION_MIN` 0 | wire format | The first version of a row. |
| `MAX_TRACESTATE_LENGTH` 512, `MAX_TRACESTATE_MEMBERS` 32 | wire format | The W3C trace context standard. |
| `MAX_STORED_TRACE_CONTEXT_LENGTH` 1 200 | wire format | Both W3C fields at their longest. |
| `TIMESTAMPTZ_OID` 1 184 | wire format | The PostgreSQL number of the type timestamptz. |
| `DEFAULT_UNAVAILABLE_RETRY_AFTER_SECONDS` 1 | wire format | The Retry-After of a 503 when nobody knows a better time. |
| `OPEN` 1 | wire format | The number of the WebSocket state "open". |
| `TOO_LARGE_STATUS` 413 | wire format | The HTTP status "content too large". |
| `MAX_ADMIN_CHILDREN` 1 000 | algorithm | Equal to the most children one parent workflow may have, so the list is always complete. |
| `MAX_BATCH_ATTEMPTS` 4 | algorithm | A planned action is planned again after a race; more tries hide a real conflict. |
| `RETRIES` 12 | algorithm | Two approvers who decide at once race for one row, and each lost race is read again. |
| `BULK_CLEANUP_RECHECK_MS` 900 000 (15 min) | algorithm | Files of a running job are looked at again later; the wait changes no result. |
| `MAX_CLEANUP_DELAY_MS` 86 400 000 (1 d) | algorithm | A cleanup of a far deadline wakes up once a day and waits again. |
| `DELETE_CHUNK` 20 | algorithm | Files deleted side by side; a larger group only makes one step longer. |
| `MAX_BULK_PARTS` 200 | algorithm | A checkpoint lists every part, so an export with more rows gets larger parts instead. |
| `DEFAULT_BULK_PARSE_LIMITS.maxBytes` 104 857 600 (100 MiB), `DEFAULT_BULK_PARSE_LIMITS.maxRowBytes` 65 536 (64 KiB), `DEFAULT_BULK_PARSE_LIMITS.maxColumns` 200 | algorithm | The defaults of the bare parser; an import passes its own maxBytes and maxRowBytes. |
| `MINUTES_PER_DAY` 1 440, `DAY_MS` 86 400 000 (1 d), `MINUTE_MS` 60 000 (1 min) | algorithm | A unit of time. |
| `MAX_STEP_DAYS` 366 | algorithm | One read of the holiday source asks for at most a year. |
| `FIRST_STEP_DAYS` 14 | algorithm | Most answers lie within two weeks, so the first read asks for no more. |
| `KEY_NONCE_LIFETIMES` 10 | algorithm | The nonce of a key must outlive every value stored under it. |
| `COMPILE_AFTER_EVALUATIONS` 8 | algorithm | Compiling costs more than a few evaluations; the answer is the same either way. |
| `COMPILED_SCOPE_LOOKUP_DEPTH` 4 | algorithm | How far the compiled form follows a path before it uses the general one. |
| `MAX_REMEMBERED_SCOPE_IDS` 1 024 | algorithm | A small memory of recent encodings; the result is the same without it. |
| `MAX_MEMOIZED_OVERRIDES` 256 | algorithm | A small memory of recent results; the result is the same without it. |
| `MIN_INDEXED_POLICIES` 16 | algorithm | Below this an index costs as much as it saves; the answer is the same either way. |
| `NONCE_BYTES` 12 | algorithm | The nonce length of AES-GCM. |
| `KEY_BYTES` 32 | algorithm | The key length of AES-256. |
| `DEFAULT_PAGE_SIZE` 100 | algorithm | Used when the store names no page size of its own. |
| `INCLUDE_PAGE_SIZE` 100 | algorithm | The largest page a repository reads. |
| `INCLUDE_KEYS_PER_QUERY` 100 | algorithm | Equal to the values one "in" may hold, so a lookup is never refused. |
| `DEFAULT_AUDIT_VALUE_LIMITS.maxNodes` 10 000, `DEFAULT_AUDIT_VALUE_LIMITS.maxDepth` 64 | algorithm | The two defaults above as one value. |
| `MAX_UNSEALED_FINDINGS` 100 | algorithm | A report names the first findings; the counts stay exact. |
| `MAX_DELIVERY_RETRY_DELAY_MS` 604 800 000 (7 d) | algorithm | The inbox keeps processed messages at least this long, so a late retry is still seen as a repeat. |
| `MAX_FAIR_ROUNDS` 4 | algorithm | Later rounds hand out slots nobody took; more rounds find almost nothing. |
| `MAX_FAIR_CURSORS` 1 024 | algorithm | A small memory of where each worker stopped; forgetting one costs one uneven round. |
| `MAX_SCHEDULE_FAILURE_BACKOFF_EXPONENT` 53 | algorithm | A larger exponent leaves the exact whole numbers of JavaScript; maxDelayMs is reached long before. |
| `MAX_RETENTION_DAYS` 36 500 | algorithm | A hundred years; a longer time is a typing mistake. |
| `DEFAULT_MAX_STEPS` 1 000 | algorithm | Run() stops after this many steps and is called again; it is its third argument. |
| `EXPORT_PAGE` 100 | algorithm | One step holds one page in memory, whatever the size of the export. |
| `ATTEMPTS` 3 | algorithm | A lost race is read again; more tries hide a real conflict. |
| `MAX_CACHED_TIME_ZONES` 256 | algorithm | A small memory of time zones; the result is the same without it. |
| `STABLE_MS` 10 000 (10 s) | algorithm | A connection that lasted this long was a good one, so the next wait starts small. |
| `MAX_LIVE_CHANGED_RECORDS` 100 | algorithm | With more changed records only the list is signalled, and clients read it once. |
| `RATE_WINDOW_MS` 10 000 (10 s) | algorithm | The ten seconds of maxInboundMessagesPer10s. |
| `SWEEP_MS` 1 000 (1 s) | algorithm | How often idle connections are looked for; idleMs decides which are idle. |
| `JITTER` 0.2 | algorithm | Spreads the checks of connections that opened together. |
| `DEFAULT_PAGE` 50 | algorithm | A list route answers this many rows when the caller names no limit from 1 to 100. |
| `MARK_STEP` 500 | algorithm | "read all" works in small steps so that it never holds a long write. |
| `MARK_STEPS` 20 | algorithm | One "read all" call ends after this many steps and says that more is left. |
| `NESTED_ABANDON_GRACE_MS` 250 | algorithm | The least time cancelled children get to stop when the deadline leaves none. |
| `PRUNE_COUNT_CAP` 10 000 | algorithm | A dry run counts up to this, so it stays cheap on a large table. |
| `SWEEP_INTERVAL_MS` 60 000 (1 min) | algorithm | How often finished windows are looked for; receiptTtlMs decides how long they stay. |
| `BEST_EFFORT_WAIT_MS` 5 000 (5 s) | algorithm | How long work whose failure changes nothing may hold up an answer. |
| `BLOCK_SIZE` 64 | algorithm | The block length of SHA-256. |
| `DEFAULT_ROTATION_OVERLAP_MS` 86 400 000 (1 d) | algorithm | How long the old secret works after a rotation when the call names no overlapMs from 0 to 7 days. |
| `CAPACITY_SWEEP_BATCH` 1 024 | algorithm | A full store looks at this many old entries before it refuses a new one. |
| `ACQUIRE_ATTEMPTS` 3, `AUDIT_CHAIN_ATTEMPTS` 20, `DEADLOCK_RETRIES` 5, `VANISHED_RETRIES` 2, `PRUNE_DEADLOCK_RETRIES` 5, `LOCK_CONFLICT_RETRIES` 5, `LOCK_ATTEMPTS` 3, `QUOTA_ATTEMPTS` 10 | algorithm | A lost race is tried again at once; more tries hide a real conflict. |
| `KILL_REPEAT_MS` 250 | algorithm | A KILL QUERY that arrives between two statements hits nothing, so it is sent again. |
| `WALK_CHUNK` 256 | algorithm | Tenants read per step of the index walk; the result is the same with any size. |
| `MAX_RETRY_DELAY_MS` 100 | algorithm | A short random wait, so transactions that collided do not start again together. |
| `MAX_CAUSE_DEPTH` 6 | algorithm | How many wrapped errors are searched for the error of the driver. |
| `AUTHORITY_GAP_PROBE_LIMIT` 1 000 | algorithm | The count only feeds a warning, so it stops here. |
| `PAGE` 100 | algorithm | Rows read per step; the result is the same with any size. |
| `DEFAULT_CLAIM_LIMIT` 100 | algorithm | A claim without a limit takes this many; one claim takes at most 100. |
| `MAX_REPORTED_CONFLICTS` 20 | algorithm | A report names the first conflicts; the count stays exact. |
| `SQLITE_JSON_IN_THRESHOLD` 10 | algorithm | Longer lists are bound as one value, because D1 allows 100 bound values. |
| `MAX_ROW_TAG_ID_BYTES` 128 | algorithm | A longer id uses the cache tag of the whole entity. |
| `MAX_DRAINED_BODY_BYTES` 65 536 (64 KiB) | algorithm | With more unread bytes the connection is closed instead of read to the end. |
| `IDEMPOTENCY_LEASE_MS` 30 000 (30 s) | algorithm | Renewed at a third of it while the write runs, so a long write keeps its key. |
| `MAX_REMEMBERED` 1 000, `SHAPE_CACHE_ENTRIES` 1 000 | algorithm | A small memory of recent statements; the result is the same without it. |
| `SHAPE_CACHE_TEXT` 8 192 | algorithm | Longer statements are read again each time instead of being remembered. |
| `MAX_BULK_ERROR_BYTES` 40 960 (40 KiB) | security bound | Keeps the errors of a checkpoint inside the 64 KiB a checkpoint may have. |
| `MAX_HOURS_PER_DAY` 24 | security bound | A calendar comes from data, and more opening hours than hours in a day are a mistake. |
| `MAX_LISTED_DATES` 10 000 | security bound | A calendar comes from data and is held in memory. |
| `MAX_TIME_ZONE_LENGTH` 64 | security bound | Longer than any time zone name, so other text is refused before it is looked up. |
| `MAX_SEARCH_DAYS` 3 653 | security bound | A calendar without an open day ends the search here instead of never. |
| `MAX_KEY_LENGTH` 200 | security bound | A calendar key reaches the holiday source of the application. |
| `MAX_CACHE_KEY_DEPTH` 100, `MAX_CACHE_KEY_KEYS` 10 000, `MAX_CACHE_KEY_BYTES` 2 048 (2 KiB), `MAX_CACHE_KEY_ITEMS` 10 000 (10 s), `MAX_CACHE_KEY_NODES` 10 000 | security bound | A cache key is built from what the caller sent. |
| `MAX_CACHE_TAGS_PER_CALL` 100 | security bound | Every tag is one more write to the cache store. |
| `KEY_NONCE_MAX_LENGTH` 64 | security bound | A longer value in the cache store was not written by the framework. |
| `MAX_POLICY_INPUT_BYTES` 1 048 576 (1 MiB), `MAX_POLICY_INPUT_DEPTH` 20, `MAX_POLICY_INPUT_NODES` 5 000, `MAX_POLICY_ARRAY_ITEMS` 500, `MAX_READ_SET_PREDICATE_NODES` 10 000 | security bound | Policies come from data and all are evaluated for each decision. |
| `MAX_ADMIN_CURSOR_LENGTH` 512 | security bound | Longer than any cursor a store writes, so other text is refused unread. |
| `MAX_PREDICATE_EVALUATION_DEPTH` 256 | security bound | A deeper condition could exhaust the stack; the answer is then "unknown". |
| `MAX_FENCING_FIELD_LENGTH` 2 048 | security bound | A fencing field is a key in a store. |
| `MAX_RESTRICTION_ENTRIES` 128 | security bound | A restriction travels with every request of a machine key. |
| `MAX_INCLUDE_PARAMETER_BYTES` 512, `MAX_INCLUDE_PARAMETER_PATHS` 16 | security bound | The text comes from the caller; the entity's include list allows no more. |
| `MAX_INCLUDE_PATH_DEPTH` 4 | security bound | The hard maximum of includes.maxDepth; each level multiplies the rows. |
| `MAX_ALLOWLIST_PATHS` 64 | security bound | More include paths than any client asks for. |
| `MIN_KEY_BYTES` 32 | security bound | A shorter key makes the keyed hash guessable. |
| `MAX_AUDIT_REASON_LENGTH` 1 000 | security bound | The text comes from the caller and is kept as long as the audit record. |
| `MAX_DUE_DELIVERY_LIMIT` 1 000 | security bound | One call returns at most this many due messages; ask again for more. |
| `MAX_STORED_JOB_PAYLOAD_BYTES` 1 048 576 (1 MiB), `MAX_STORED_SCHEDULE_PAYLOAD_BYTES` 1 048 576 (1 MiB) | security bound | Every shipped store can hold this much, and a worker reads it into memory. |
| `MIN_JOB_RETENTION_MS` 86 400 000 (1 d) | security bound | A deleted job no longer stops a repeat of the same key. |
| `MAX_RETENTION_NAME_LENGTH` 128 | security bound | The name is a label in the job result and in metrics. |
| `MAX_ITERATIONS` 5 256 000 | security bound | A schedule that never fires ends the search here instead of never. |
| `MAX_JOB_JSON_DEPTH` 50, `MAX_JOB_JSON_TOTAL_KEYS` 10 000, `MAX_JOB_JSON_STRING_BYTES` 65 536 (64 KiB), `MAX_JOB_JSON_SERIALIZED_BYTES` 1 048 576 (1 MiB) | security bound | A payload is checked and stored whole; keep large data in object storage. |
| `MAX_FEATURE_FLAG_ATTRIBUTES` 64, `MAX_FEATURE_FLAG_KEY_LENGTH` 256, `MAX_FEATURE_FLAG_STRING_BYTES` 1 024 (1 KiB) | security bound | The attributes are sent to the flag service with every question. |
| `MAX_ACTIVE_HOLDS` 500 | security bound | Every delete reads all active holds of the tenant. |
| `MAX_HOLD_REASON` 1 000 | security bound | The text comes from the caller. |
| `MAX_DEFINITION_DEPTH` 64 | security bound | A definition is hashed whole; a deeper one is a mistake. |
| `MAX_DEFINITION_NODES` 10 000 | security bound | A definition is hashed whole; a larger one is a mistake. |
| `DEFAULT_MAX_DEPTH` 64, `DEFAULT_MAX_NODES` 10 000 | security bound | Internal copies of data; a part that needs another bound passes its own. |
| `MAX_LIVE_BATCH_MESSAGES` 1 000 | security bound | One publish call holds its messages in memory; call it again for more. |
| `SECRET_BYTES` 32 | security bound | 256 random bits cannot be guessed. |
| `MAX_ROTATION_CHAIN` 100 | security bound | How many old keys are followed; a longer chain is refused. |
| `MAX_ATTRIBUTE_BYTES` 8 192 (8 KiB) | security bound | Attributes travel with every request of the key. |
| `MAX_NOTIFICATION_PAYLOAD_BYTES` 8 192 (8 KiB) | security bound | A notification says what happened; the application reads the rest when it is opened. |
| `MAX_NOTIFICATION_CHANNELS` 8 | security bound | Each channel is one more write in the transaction of the caller. |
| `MAX_NOTIFICATION_RECIPIENTS` 100 | security bound | All rows are written in the transaction of the caller; use a job for more. |
| `MAX_PAGE` 100 | security bound | The most rows one page of a list route holds. |
| `MIN_MASKING_KEY_BYTES` 16 | security bound | A shorter key makes masked values guessable. |
| `MIN_PARTIAL_MASK_LENGTH` 8 | security bound | A shorter value would show most of itself, so it is masked whole. |
| `MAX_RECORDED_EFFECT_FAILURES` 100 | security bound | The result keeps the first failures in memory; telemetry reports every one. |
| `MAX_EFFECT_NAME_LENGTH` 128 | security bound | The name is a label in metrics and traces. |
| `MAX_DEPTH` 32 | security bound | How deep a value in a batch command may nest. |
| `MAX_QUERY_FIELD_BYTES` 1 024 (1 KiB) | security bound | Longer than any column name. |
| `MAX_QUERY_CURSOR_BYTES` 16 384 (16 KiB) | security bound | Longer than any cursor the framework writes. |
| `MAX_QUERY_VALUE_BYTES` 8 192 (8 KiB) | security bound | One value of a filter, also inside a long "in" list. |
| `MAX_QUERY_TOTAL_VALUE_BYTES` 65 536 (64 KiB) | security bound | All values of one query together. |
| `TRUSTED_SCOPE_LIMITS.maxPredicateDepth` 256, `TRUSTED_SCOPE_LIMITS.maxPredicateNodes` 100 000, `TRUSTED_SCOPE_LIMITS.maxOrBranches` 100 000, `TRUSTED_SCOPE_LIMITS.maxInValues` 100 000 | security bound | The conditions of the framework's own scope and policies; no caller writes them. |
| `MAX_READ_MODEL_SOURCES` 32 | security bound | Every source is a query, and their rows are joined in memory. |
| `MAX_READ_MODEL_JOINS` 31 | security bound | One less than the sources. |
| `MAX_READ_MODEL_SOURCE_ROWS` 100 000, `MAX_READ_MODEL_OUTPUT_ROWS` 100 000, `MAX_READ_MODEL_INDEXED_ROWS` 250 000 | security bound | The rows are joined in memory. |
| `MAX_RULE_SET_RULES` 10 000, `MAX_RULE_NODES` 10 000 | security bound | Rules come from data and all are evaluated for each decision. |
| `MAX_AUTHORIZATION_SNAPSHOT_DEPTH` 64, `MAX_AUTHORIZATION_SNAPSHOT_NODES` 10 000 | security bound | The facts of a decision are copied and hashed whole. |
| `MAX_IDENTIFIER_BYTES` 512 | security bound | Longer than any id of an identity provider. |
| `MAX_DYNAMIC_FACTS` 64 | security bound | The facts are stored with every job. |
| `DEFAULT_MAX_DELEGATION_DEPTH` 1 | security bound | Who acts for whom stays one step long, so an audit record can name both. |
| `MAX_METRIC_LABEL_LENGTH` 128 | security bound | A metric label is kept by the monitoring system for every value. |
| `MAX_METRIC_LABEL_VALUES` 500 | security bound | More values would make the monitoring system slow and costly; later ones count as "other". |
| `MAX_TELEMETRY_LOG_ATTRIBUTES` 32, `MAX_TELEMETRY_LOG_STRING_BYTES` 1 024 (1 KiB) | security bound | Log data may come from a caller. |
| `MAX_SPAN_ATTRIBUTE_LENGTH` 128 | security bound | Span data may come from a caller. |
| `MAX_WEBHOOK_BODY_BYTES` 262 144 (256 KiB) | security bound | Every attempt builds, signs and sends the body; project fewer fields instead. |
| `MAX_ROTATION_OVERLAP_MS` 604 800 000 (7 d) | security bound | An old secret that may have leaked must end. |
| `MAX_LIVE_SECRETS` 4 | security bound | Each secret is one more signature on every request. |
| `MAX_SIGNATURES` 16 | security bound | Every signature of a request costs one hash per secret. |
| `MAX_WORKFLOW_CHILDREN_PER_STEP` 32 | security bound | All children of a step are written in one transaction. |
| `MAX_SANITIZED_INPUT` 4 096 | security bound | The error text of a dependency is cleaned; longer text is cut first. |
| `MAX_DOCUMENT_BYTES` 33 554 432 (32 MiB) | security bound | A file given to the CLI is read into memory. |
| `MAX_CASCADE_LEVELS` 64 | security bound | More levels than a workflow tree may have; ends a loop in damaged data. |
| `MIN_KEY_BYTES` 32 | security bound | A shorter key makes the signed context guessable. |
| `MAX_SUBJECT_REQUESTS` 1 000 | security bound | The requests of one person are read whole. |
| `MAX_MEMBERSHIP_ROWS` 10 000 | security bound | With more members the field counts as unknown, so a rule on it refuses. |
| `MAX_CAUSE_DEPTH` 6 | security bound | A chain of causes that points at itself must end. |
| `MAX_BODY_BYTES` 65 536 (64 KiB) | security bound | The body of an action is a small form; send files as an upload. |
| `MAX_LIST_PAGE` 1 000 000 | security bound | Pagination.maxOffset is the setting; this only refuses absurd numbers early. |
| `MAX_BODY_BYTES` 16 384 (16 KiB) | security bound | These routes take a few short fields. |
| `MAX_ISSUE_PATH_LENGTH` 200 | security bound | The name of a refused field comes from the caller. |
| `MAX_ISSUE_MESSAGE_LENGTH` 300 | security bound | The message may repeat what the caller sent. |
| `MAX_IDEMPOTENCY_CANONICAL_BYTES` 1 048 576 (1 MiB) | security bound | The body is hashed whole to compare a repeat with the first request. |
| `MAX_SERIALIZED_RESPONSE_BODY_BYTES` 4 194 304 (4 MiB) | security bound | The answer is stored to replay it; a larger one is not replayed. |
| `MAX_RATE_LIMIT_KEY_LENGTH` 128 | security bound | The key is kept by the rate limit store. |
| `MAX_AUTHORIZATION_HEADER` 256 | security bound | Longer than any machine key, so other text is refused unread. |
| `MAX_REDACTION_DEPTH` 32 | security bound | Deeper parts of a logged value are left out. |
| `MAX_REQUEST_METADATA_LENGTH` 256 | security bound | Ids from headers go into logs and records. |
| `MAX_USER_AGENT_LENGTH` 512 | security bound | The header goes into audit records. |
| `DEFAULT_MAX_QUERY_PARAMETER_BYTES` 65 536 (64 KiB) | security bound | Longer than the address of a request may be on most servers. |
| `MAX_CONTROL_FRAMES_PER_10S` 100 | security bound | No client sends more ping or pong frames. |
| `MAX_HEADER_BYTES` 16 384 (16 KiB) | security bound | The receiver is chosen by a tenant; larger headers fail the attempt. |
| `MAX_REPORT_BYTES` 67 108 864 (64 MiB) | security bound | Far above the report of the largest maxErrors. |
| `MAX_PART_BYTES` 4 294 967 296 (4 GiB) | security bound | Bounds what a client reads; one part is one page of rows. |
| `MAX_DEPTH` 16 | security bound | A contract is written by hand; a deeper one is a mistake. |
| `MAX_PROPERTIES` 256 | security bound | A contract is written by hand; a larger one is a mistake. |
| `MAX_MEDIA_TYPES` 16 | security bound | A contract is written by hand; a longer list is a mistake. |
| `MAX_BRANCHES` 64 | security bound | A contract is written by hand; more alternatives are a mistake. |
| `MAX_EXAMPLES` 32 | security bound | A contract is written by hand; more examples are a mistake. |
| `MAX_KEY_LENGTH` 200 | security bound | The name of an operation is a label in the report. |
| `MAX_SHAPE_LENGTH` 2 000 | security bound | A recorded statement is cut to this. |
| `MAX_STATEMENT_LENGTH` 262 144 | security bound | A longer statement is not read, so one bulk write cannot stall a request. |
| `MAX_SHAPE_FILE_BYTES` 8 388 608 (8 MiB), `MAX_SHAPE_FILE_QUERIES` 10 000 | security bound | The file is read into memory. |
| `MAX_FILE_BYTES` 4 194 304 (4 MiB), `SECRETS_RULES.maxBytes` 4 194 304 (4 MiB) | security bound | The file is decrypted in memory. |
| `MAX_SECRET_VALUE_BYTES` 65 536 (64 KiB) | security bound | A secret is a short text or a key, not a document. |
| `MAX_MASTER_KEY_BYTES` 65 536 (64 KiB), `KEY_RULES.maxBytes` 65 536 (64 KiB) | security bound | A key file is a few lines; another file is refused. |
| `MAX_PRUNE_LIMIT` 90 | platform limit | One batch binds its ids in one statement and D1 allows 100 bound values. |
| `MAX_QUERY_JSON_BYTES` 65 536 (64 KiB) | platform limit | One query parameter holds at most 64 KiB, so no larger filter or sort could arrive. |
| `MAX_LOOP_INTERVAL_MS` 2 147 483 647, `MAX_TIMER_DELAY_MS` 2 147 483 647, `MAX_TIMER_MS` 2 147 483 647 | platform limit | A longer timer fires at once on every JavaScript platform. |
| `MAX_DATE_MS` 8 640 000 000 000 000 (100 000 000 d) | platform limit | The largest time a JavaScript Date holds. |
| `ERASURE_BATCH` 20 | platform limit | The ids of one step stay far below the 100 bound values of D1. |
| `PAGE` 50 | platform limit | One page stays far below the 100 bound values of D1. |
| `KV_MIN_EXPIRATION_TTL_SECONDS` 60 | platform limit | Cloudflare KV refuses a shorter lifetime. |
| `DEFAULT_MAX_BATCH_ITEMS` 100 | platform limit | Used when the database names no limit of its own. |
| `D1_MAX_BOUND_PARAMETERS` 100 | platform limit | D1 refuses a statement with more bound values. |
| `D1_MAX_BOUND_PARAMETERS` 90 | platform limit | D1 refuses a statement with more than 100 bound values; a few are kept free. |
| `D1_OUTBOX_RETENTION_DIALECT.maxIdsPerDelete` 90 | platform limit | D1 refuses a statement with more than 100 bound values. |
| `MAX_IDENTIFIER` 63 | platform limit | PostgreSQL cuts a longer name. |
| `CHUNK` 5, `ID_CHUNK` 50, `IDS` 90, `PRUNE_CHUNK` 90 | platform limit | One statement stays below the 100 bound values of D1. |
| `MAX_EXACT_DECIMAL_DIGITS` 15 | platform limit | A JavaScript number holds no more digits exactly. |
| `MYSQL_FROM_UNIXTIME_MAX` 32 536 771 199 999 | platform limit | The last time the MySQL function FROM_UNIXTIME accepts. |
| `DEFAULT_MAX_QUERY_JSON_BYTES` 65 536 (64 KiB) | platform limit | The bare parser refuses more than one query parameter can hold; queryLimits lowers it per entity. |
| `MAX_KEPT_HEADER_BYTES` 8 192 (8 KiB) | platform limit | Cloudflare keeps 16384 bytes per socket, and the subscriptions need the rest. |
| `MAX_PAYLOAD_BYTES` 7 999 | platform limit | PostgreSQL refuses a longer NOTIFY payload. |
| `MAX_KEY_BYTES` 1 024 (1 KiB) | platform limit | R2 refuses a longer object key. |

<!-- guards: end -->

### Where this list comes from

The numbers are read from the source code. `docs/governance/settings.json` gives every number one class: `default`, `ceiling` or `format`.
The verify run fails when a new number has no class, when a setting it names does not exist, or when this page is out of date.
After a change, run `node scripts/verification/settings.mjs --write`.
