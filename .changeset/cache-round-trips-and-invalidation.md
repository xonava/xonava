---
"@xonava/core": minor
"@xonava/adapters": minor
---

Cache workstream of 0.9. One `CacheService` per adapter and mode now serves every CRUD read and invalidation (`applicationCacheService`), so single-flight and `maxInFlight` apply across requests instead of per request. A cache access costs fewer round trips: the key nonce is read together with the tag generations, all tag generations come from one `getTagGenerations` call (new optional `CacheAdapter` method; `DbTagGenerationStore`, the MySQL store and `SharedGenerationCacheAdapter` implement it as one `IN` statement), tag memberships are no longer written by a correctness-critical cache (nothing reads them), and tags are advanced concurrently (every tag is attempted, the first failure is reported). `CacheConfig.recheckOnHit` (default `true`) can skip the second generation read after a hit.

Invalidation is finer. By default a create retires the entity's cached lists, and an update or delete retires the lists and that row's cached detail, instead of every cached read of the tenant through a shared `scope` tag. Anything that advances the entity's own cache tag still retires every read of the entity. Set `cache: { invalidation: "entity+scope" }` on an entity to restore the old tenant-wide behaviour (use it when a read's visibility depends on other entities' data). A row id that cannot carry its own tag falls back to the entity-wide tags.

`InMemoryCacheAdapter` keeps rate-limit buckets, key nonces and cached pages in separate bounded namespaces (`maxEntries`, `maxRateLimitEntries`, `maxNonceEntries`) and accepts `maxBytes` and `maxEntryBytes` for pages.

Upgrade note: cache keys and tags change, so caches start cold after the upgrade.
