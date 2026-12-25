# Performance settings

Every limit that bounds how much work a request, a batch or a background tick does is a setting, or is listed at the
end as a guard that is fixed on purpose. Each default is the 0.8 value unless the table says it changed in 0.9 or 0.10; a
setting that is not set changes nothing. A bad value fails when the entity, operation, store or adapter is built, with
a message that ends in a `Fix:` sentence. Nothing is validated lazily on the first request.

"Set on" says where the setting goes. Ranges are inclusive.

## Lists and counts

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `pagination.total` | `"bounded"` (0.8: exact) | entity `pagination`, or `CRUD(definition, { pagination })` | The count a list runs: `"bounded"`, `"exact"` or `"none"`. A request may lower it with `?total=`, never raise it. |
| `pagination.totalCap` | 10 000 | same | Rows a bounded count reads (`countUpTo(filter, totalCap + 1)`). |
| `pagination.maxOffset` | 10 000 (0.8: none) | same | The deepest offset a list reads. The tighter of it and `queryLimits.maxOffset` applies. |
| `queryLimits.maxOffset`, `maxCount` | unset | entity `queryLimits` | An offset ceiling and a count guard for the entity. |
| `queryLimits.maxPredicateDepth`, `maxPredicateNodes`, `maxOrBranches`, `maxInValues`, `maxSortFields`, `maxProjectionFields`, `maxSearchBytes` | 5, 50, 20, 100, 5, 50, 4096 | entity `queryLimits` | The size of one filter, sort, projection or search a caller may send. |
| `queryLimits.maxSearchableColumns`, `minSearchChars` | 3, 2 | entity `queryLimits` | Columns one search may touch and the shortest search text. |
| `list.abacProjection` | `"pushdown"` (0.9: `"full"`) | entity `list` | `"pushdown"`: an ABAC list route that names `fields` reads only the columns it needs. `"full"` reads every column, as 0.9 did. |
| Repository `maxPageSize` | 100 | D1 `limits.maxPageSize`; the other repositories take `maxPageSize` | Rows in one page. |
| `deleteWhere(filter, { maxRows })` | unset (no cap) | the call | Rows one `deleteWhere` deletes; `deletedCount` tells the caller to call again. |
| `lagProbeTtlMs` | 0 (probe each read) | `createPgReplicationLagPort`, `createMySqlReplicationLagPort` | How long one replica-lag reading is shared between reads. |

## Includes

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `includeLimits.maxDepth`, `maxRelations`, `maxQueries`, `maxFanout`, `maxRows` | 2, 5, 8, 50, 500 (ceilings 4, 16, 32, 1000, 10 000) | entity `includeLimits` | The shape and cost of one include request. |
| `includeLimits.concurrency` | 1 (ceiling 8) | entity `includeLimits` | Sibling relations of one level read at the same time. |
| `includeLimits.keysPerQuery` | 100 (range 1 to 100) | entity `includeLimits` | Keys in one batched `in` lookup. Lower sends smaller statements and more of them; each chunk still counts against `maxQueries`. |
| `includeLimits.pageSize` | 100 (range 1 to 100) | entity `includeLimits` | Related rows in one page of one lookup. |

The ceiling of `keysPerQuery` and `pageSize` is the repository's own limit (`maxInValues`, `maxPageSize`), so a lookup
is never refused by the repository.

## Cache

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `maxInFlight` | 1 000 | cache service config | Resolvers running at once in one process. |
| `InMemoryCacheAdapter` `maxEntries`, `maxRateLimitEntries`, `maxNonceEntries` | 10 000 each | adapter options | Entries per namespace (pages, rate-limit buckets, key nonces). |
| `InMemoryCacheAdapter` `maxBytes`, `maxEntryBytes` | unset | adapter options | Encoded size of the pages namespace and of one entry. |
| `InMemoryCacheAdapter` `sweepBatch` | 32 (range 1 to 10 000) | adapter options | Expired entries one call removes. |
| `InMemoryRateLimitStore` `maxBuckets` | 100 000 | store options | Live rate-limit buckets; a new key past it fails closed. |
| `InMemoryRateLimitStore` `sweepBatch` | 32 (range 1 to 10 000) | store options | Expired buckets one call removes. |
| `KvCacheAdapter` `maxTagMembers` | 1 000 (range 1 to 100 000) | the second constructor argument | Members kept in one tag list; the oldest are dropped first. |
| `createAbacBundleCache` `maxEntries` | 64 | the call | Built ABAC bundles kept. |

Backend writes need no setting. The counts per operation and adapter are in the [cache specification](../spec/cache.md#backend-writes). A key nonce lives ten value lifetimes; this is fixed.

## Live updates

Set on `createLiveHub({ limits, timings })` or `createDurableLiveScope({ limits, timings })`. Ranges and what happens at each limit are
in the [guide](../guides/live-updates.md#limits).

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `connections`, `maxConnectionsPerPrincipal`, `maxSubscriptionsPerConnection` | 10 000, 20, 100 | `limits` | Connections of one process, of one caller in it, and subscriptions of one connection. |
| `maxInboundBytes`, `maxInboundMessagesPer10s` | 4 096, 200 | `limits` | The size and rate of client messages. |
| `idleMs`, `maxOutboundBytes` | 90 000, 262 144 | `limits` | How long a silent connection stays, and the bytes that may wait for a slow one. |
| `recheckMs`, `checkTimeoutMs`, `checkConcurrency` | 60 000, 10 000, 16 | `timings` | How often access is checked again, the time limit of a check, and checks at once. |
| `coalesceMs` | 50 (0 = send each) | `timings` | The window in which equal signals are sent once. |
| `heartbeatMs` | 30 000 (range 1 000 to 3 600 000) | `createPostgresLiveBus` | How often the listening connection is tested. |
| `closeTimeoutMs` | 5 000 (range 1 to 600 000) | `createNodeLiveEndpoint` | How long a client may take to answer a close. |
| `minIntervalMs` | 0 (= report each) | `createLiveClient`, `subscribe` | The least time between two reports to one subscription. |
| `baseDelayMs`, `maxDelayMs` | 1 000, 30 000 | `createLiveClient` | The first and the longest limit of the random wait before connecting again. |
| `connectTimeoutMs`, `gapSpreadMs` | 15 000, 1 000 | `createLiveClient` | How long a connection may take to be ready, and the random time over which a gap is reported. |

Fixed guards: 100 records signalled by one change (then the list only), 256 signals held for one connection (then one `gap`), 1 000 messages per publish, 100 WebSocket control frames per 10
seconds and connection, 10 seconds for the PostgreSQL bus to connect.

## Jobs, schedules and workflows

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `claimLimit` | required | job, schedule and workflow dispatcher config (ceilings 100 for workflows and schedules) | Rows one tick claims. |
| `concurrency` | 1 (range 1 to `claimLimit`) | job and workflow dispatcher config | Claimed jobs or instances running side by side in one tick. |
| `authorityGapCheckIntervalMs` | 300 000 (0 = every tick) | job and workflow dispatcher config | How often the "waiting without execution authority" probe runs. |
| `runDispatchLoop` `pollIntervalMs`, `maxIdleIntervalMs`, `idleBackoffMultiplier`, `jitter` | required, `pollIntervalMs`, 2, 0 | the call | The wait between ticks and how far it grows when idle. |
| `childWorkflows.maxDepth`, `maxChildrenPerParent`, `maxTreeSize` | 4, 32, 256 | workflow definition | Size of one child-workflow tree. |
| `childWorkflows.settleLimit`, `settleConcurrency` | 50 (1 to 1000), 1 (1 to 64) | workflow definition | Ended children settled per tick and how many parents settle together. |
| `deadLetterSweepLimit` | 100 (range 1 to 1000) | PostgreSQL, MySQL and D1 job store config | Final-attempt jobs with an expired lease that one claim moves to `dead_letter`. |
| `stepTimeoutMs`, `cancellationGraceMs` | 30 000 (ceiling 300 000), 5 000 (ceiling 60 000) | workflow dispatcher config | Time one workflow step may run, and the wait for a cancelled step to stop. |

## Retention

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `limit` of each prune (jobs, delivery, audit, idempotency, temporal, workflow instances, workflow signals, sequence) | 1 000 (ceiling 10 000) | the prune | Rows one batch deletes. |
| `maxBatchesPerPrune`, `maxDurationMsPerPrune` | 10 (ceiling 10 000), 30 000 | retention runner | Batches and time one run may use. |
| `deliveryCheckConcurrency` | 16 (range 1 to 256) | outbox table retention options | Delivery checks that run at once when the store has no `getMany`. |

## Audit, read models and operations

| Setting | Default | Set on | What it bounds |
| --- | --- | --- | --- |
| `audit.valueLimits.maxNodes`, `maxDepth` | 10 000, 64 (ceilings 100 000, 256) | entity `audit`, or an operation's `audit` | How much of a before or after value one audit record keeps. The rest becomes `"[truncated]"`. Applies to the framework's sanitizer; a sanitizer you supply owns its own bounds. |
| Read model `maxSourceRows`, `maxOutputRows` | required (ceiling 100 000 each) | read-model plan | Rows one source returns and one result carries. |
| Read model `maxIndexedRows` | 250 000 (range 1 to 250 000) | read-model plan | Rows the joins index in memory across one read. |
| Read model `timeoutMs` | 30 000 (ceiling 300 000) | `executeReadModel` options | Time budget of one read. |

## Fixed guards

These stay fixed on purpose. They bound hostile or malformed input, or they are part of a stored format, so making them
configurable would change a security or compatibility property rather than a cost.

| Guard | Value | Why it is not a setting |
| --- | --- | --- |
| Canonical JSON limits, fingerprint ceilings | `CANONICAL_JSON_LIMITS_V1`, 1 MiB | They are part of the format version; changing them changes digests. |
| Cache key, tag and part limits | 2 KiB key, 100 tags, 10 000 nodes | Backing stores cap keys themselves (KV allows 512 bytes); one process-wide value cannot be right for every adapter. |
| Authorization snapshot and definition node caps | 10 000 nodes, depth 64 | A guard on policy material the framework freezes; raising it per deployment would weaken the fail-closed check. Policy count is handled by the linear scope predicate. |
| `MAX_PREDICATE_EVALUATION_DEPTH` | 256 | Stack safety. |
| Request body, query parameter and JSON filter byte limits | 1 MiB, 64 KiB | Per route (`maxBodyBytes`) and per query budget already; the pre-parse ceiling stays fixed. |
| Idempotency lease on HTTP writes | 30 000 ms | Lives in the write handler; tracked for a later change with the write path. |

## Where this is documented

Each setting is explained next to the feature: [list pagination and totals](../guides/list-pagination-and-totals.md),
[persistence setup](../guides/persistence-setup.md), [events and workflows](../guides/events-and-workflows.md) and the
[0.9 plan](../plans/0.9-performance-and-scale.md).
