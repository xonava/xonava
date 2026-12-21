---
"@xonava/core": minor
"@xonava/adapters": minor
---

Cache workstream of 0.9. One `CacheService` per adapter and mode now serves every CRUD read and invalidation (`applicationCacheService`), so single-flight and `maxInFlight` apply across requests instead of per request. A cache access costs fewer round trips: the key nonce is read together with the tag generations, all tag generations come from one `getTagGenerations` call (new optional `CacheAdapter` method; `DbTagGenerationStore`, the MySQL store and `SharedGenerationCacheAdapter` implement it as one `IN` statement), tag memberships are no longer written by a correctness-critical cache (nothing reads them), and tags are advanced concurrently (every tag is attempted, the first failure is reported). `CacheConfig.recheckOnHit` (default `true`) can skip the second generation read after a hit.

Invalidation is finer where it is provably safe. A create retires the entity's cached lists, and an update or delete retires the lists and that row's cached detail, instead of every cached read of the tenant through a shared `scope` tag, but only when the framework can prove that a cached read depends on nothing but the entity's own rows: no `include` allowlist, no `projectResult` or other function in `crud.list` / `crud.detail`, no full-text search strategy, and an ABAC bundle (if any) whose every condition is well formed and names only columns of the entity. In every other case, or when it cannot tell, the tenant-wide `scope` tag is kept exactly as before. `cache: { invalidation: "entity" | "entity+scope" }` on an entity always wins. Anything that advances the entity's own cache tag still retires every read of the entity. A row id that cannot carry its own tag falls back to the entity-wide tags.

`InMemoryCacheAdapter` keeps rate-limit buckets, key nonces and cached pages in separate bounded namespaces (`maxEntries`, `maxRateLimitEntries`, `maxNonceEntries`) and accepts `maxBytes` and `maxEntryBytes` for pages.

Upgrade note: cache keys and tags change, so caches start cold after the upgrade.
