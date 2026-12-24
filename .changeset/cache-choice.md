---
"@xonava/core": minor
"@xonava/adapters": minor
---

An entity can choose what is cached: `cache.list` and `cache.detail` take `false` (always fresh, the cache is not touched) or `{ ttlMs }`, and `cache.maxEntryBytes` returns a larger answer without storing it. The settings work the same over every cache adapter. `CacheService.getOrSet` takes them per call as `{ maxEntryBytes, telemetry }`, and an unknown key in an entity's `cache` section is now refused.

A cached answer that cannot be read no longer fails the request, also with permission rules: it is read from the database again. Generated list and detail routes now report cache failures to the application's `telemetry`. A tag generation that cannot be read still fails the request.

A cache backend that does not answer no longer blocks a read, or later reads of the same key: a cached lookup waits at most five seconds for it and then answers from the source.
