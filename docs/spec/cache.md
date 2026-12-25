# Cache

## Scope

This specification defines cache keys, value operations, expiry, tags, generation fencing, consistency declaration, and failures without prescribing a provider.

## Data model and resource limits

A key is a bounded encoded sequence of prefix, trusted scope, and suffix. Key-part canonicalization MUST be deterministic. The canonical profile accepts primitives, arrays, maps, sets, timestamps, and arbitrary-precision integers through explicit tagged encodings. It gives tagged representations to absence, non-finite numbers, timestamps, arbitrary-precision integers, maps, and sets. Map entries and set elements MUST be deterministically ordered. Objects using reserved `$type`, cycles, invalid timestamps, and unsupported instances MUST be rejected.

The canonical profile limits nesting to 100, object members to 10,000, collection items to 10,000, visited nodes to 10,000, and each encoded key/key-part to 2,048 UTF-8 bytes. Language profiles MUST apply equivalent limits and bytes.

A built-in cached read whose query would push the literal key past the limit MUST replace only the query part with a tagged SHA-256 of its full canonical serialisation; prefix and scope stay literal, keys that fit are unchanged, and a digest cannot equal a literal part. A read that still cannot be keyed (a part outside the other limits, or a prefix and scope too long) MUST be served uncached, not fail.

## Requirements

Lookup MUST return stored value, explicit absence, or failure. Store associates a value and OPTIONAL positive expiry. Delete reports whether removal occurred. Membership reports presence without conflating failure. Clear removes entries in the cache namespace. Expired entries MUST NOT be returned as present. A language profile MUST document its configured/default expiry behavior; the neutral specification does not impose a default.

Tag addition associates key and tag; tag lookup returns associations; tag deletion removes the tag namespace. Correctness-critical tagged caching MUST require declared linearizable generation consistency, fleet-shared coherence, generation lookup, and atomic generation advancement. A resolver MUST avoid publishing a value when invalidation advanced the observed generation. Deleting or directly storing a key MUST make every tagged value previously cached for that key unreadable on every instance sharing the backend, without the caller naming its tags; an implementation MAY do this with a per-key nonce folded into the tagged storage key, and a retired or expired nonce MUST NOT be reused. Process-local fallback generation state MUST be bounded independently of caller-controlled tag cardinality and MUST NOT permit an evicted or forgotten generation to make stale data readable again.

A provider that stores values, tag lists, revisions, or generation counters in one key namespace MUST reject (validation failure, before any storage access) a caller key that collides with an internal key prefix, on every operation that takes a key. The Cloudflare KV adapter reserves `__tag__:` and `__revision__:`.

`getOrSet` never caches `undefined`: a resolver that returns `undefined` yields that result to the caller, nothing is stored, and the resolver runs again on the next lookup (a lookup reads `undefined` as a miss, so a stored one would only be reported by membership checks and never served).

A tagged lookup MAY read the key nonce and the tag generations concurrently and MAY read all generations with one `getTagGenerations` call, which MUST answer one generation per requested tag in order; any other answer MUST fail closed. A correctness-critical service MUST NOT depend on tag membership and SHOULD NOT write it (see also [Backend writes](#backend-writes)). Invalidating several tags MUST attempt every tag and then report the first failure. After a tagged hit's payload read the service re-reads the generations unless `recheckOnHit` is `false`.

A CRUD cache MUST use per-entity and per-row invalidation instead of the tenant-wide `scope` tag only when it can prove that a cached read depends solely on the entity's own rows (no included entity, no read hook, no external search, and every ABAC condition well formed over the entity's own columns); it MUST keep the tenant-wide tag in every other case and when it cannot tell. An explicit entity setting overrides the rule. A read that keeps the tenant-wide tag MUST also carry the per-entity list or row tag, so a write that proved the narrow mode still retires it.

### Choosing what is cached

The runtime's `defaults.cache` gives `ttlMs` and `maxEntryBytes` for every entity that has a cache section; it never turns a cache on. An entity's cache section MAY turn the cache off for one read route (`list: false`, `detail: false`), set the expiry of one route (`list.ttlMs`, `detail.ttlMs`) and set a size limit (`maxEntryBytes`). Each is enforced by the core cache service and the read routes, so it MUST mean the same over every adapter, and no adapter takes an option for it. An unknown key, a value that is not a positive safe integer, and a section that turns both routes off MUST be refused when the entity is defined. Omitted settings change nothing.

- A route that is off MUST read fresh data and MUST NOT call the cache adapter for its answers. A rate limit that counts in the same adapter is separate and stays.
- Writes MUST keep advancing the tags of both routes, also when one is off: during a rolling deployment a process of the previous version may still hold its answers.
- With a size limit, a resolved value is measured once: the UTF-8 bytes of its JSON text, with an arbitrary-precision integer as its quoted decimal text, a set as an array and a map as an array of pairs. Measuring stops at the limit. A larger value, or one that cannot be measured, MUST be returned to every waiting caller and MUST cause no write at all (no value, key nonce or tag list). It is not an error. Without a limit nothing is measured. A lookup that joins one in flight takes that call's settings.

In-flight coalescing MAY combine misses in one service instance. It MUST be bounded and MUST NOT imply cross-process single-flight behavior or provide correctness.

## Backend writes

An adapter whose generations are linearizable and need no second path declares `generationsDecideValidity`: a best-effort service then writes no tag membership for an entry stored under a backend generation, and `invalidateTag` MUST fail when the generation could not be advanced. An entry stored while generations could not be read MUST still be listed. An adapter that does not declare it keeps its lists. No write MAY be saved at the price of a weaker invalidation.

A key nonce lives ten value lifetimes, so a refill writes the value only. It is retired by delete and set, never by age.

Backend operations per cache operation, measured by `packages/adapters/src/cache/__tests__/cacheWriteCounts.test.ts`, which fails when this table is out of date. `KV g/p/d` counts KV gets, puts and deletes; `mem r/w` counts reads and writes of the in-memory adapter; `SQL` counts statements on the generation table (PostgreSQL, D1; a MySQL advance is a short transaction of four round trips). "refresh" is the first read after the value expired. Operations with tags use `getOrSet`.

| Operation | InMemory, best-effort | KV, best-effort | Shared(InMemory), best-effort | Shared(InMemory), critical | Shared(KV), best-effort | Shared(KV), critical |
| --- | --- | --- | --- | --- | --- | --- |
| first read, 0 tags | mem 1/1 | KV 1/1/0 (0.11: KV 1/2/0) | mem 1/1, SQL 0 | mem 1/1, SQL 0 | KV 1/1/0, SQL 0 (0.11: KV 1/2/0, SQL 0) | KV 1/1/0, SQL 0 (0.11: KV 1/2/0, SQL 0) |
| hit, 0 tags | mem 1/0 | KV 1/0/0 | mem 1/0, SQL 0 | mem 1/0, SQL 0 | KV 1/0/0, SQL 0 | KV 1/0/0, SQL 0 |
| refresh, 0 tags | mem 1/1 | KV 1/1/0 (0.11: KV 1/2/0) | mem 1/1, SQL 0 | mem 1/1, SQL 0 | KV 1/1/0, SQL 0 (0.11: KV 1/2/0, SQL 0) | KV 1/1/0, SQL 0 (0.11: KV 1/2/0, SQL 0) |
| first read, 1 tags | mem 4/2 (0.11: mem 4/3) | KV 6/3/0 (0.11: KV 6/5/0) | mem 2/2, SQL 2 (0.11: mem 2/3, SQL 2) | mem 2/2, SQL 2 | KV 2/2/0, SQL 2 (0.11: KV 4/5/0, SQL 2) | KV 2/2/0, SQL 2 (0.11: KV 2/4/0, SQL 2) |
| hit, 1 tags | mem 4/0 | KV 4/0/0 | mem 2/0, SQL 2 | mem 2/0, SQL 2 | KV 2/0/0, SQL 2 | KV 2/0/0, SQL 2 |
| refresh, 1 tags | mem 5/1 (0.11: mem 4/3) | KV 7/2/0 (0.11: KV 6/5/0) | mem 3/1, SQL 2 (0.11: mem 2/3, SQL 2) | mem 3/1, SQL 2 (0.11: mem 2/2, SQL 2) | KV 3/1/0, SQL 2 (0.11: KV 4/5/0, SQL 2) | KV 3/1/0, SQL 2 (0.11: KV 2/4/0, SQL 2) |
| first read, 3 tags | mem 8/2 (0.11: mem 8/5) | KV 14/5/0 (0.11: KV 14/7/0) | mem 2/2, SQL 2 (0.11: mem 2/5, SQL 2) | mem 2/2, SQL 2 | KV 2/2/0, SQL 2 (0.11: KV 8/7/0, SQL 2) | KV 2/2/0, SQL 2 (0.11: KV 2/4/0, SQL 2) |
| hit, 3 tags | mem 8/0 | KV 8/0/0 | mem 2/0, SQL 2 | mem 2/0, SQL 2 | KV 2/0/0, SQL 2 | KV 2/0/0, SQL 2 |
| refresh, 3 tags | mem 9/1 (0.11: mem 8/5) | KV 15/4/0 (0.11: KV 14/7/0) | mem 3/1, SQL 2 (0.11: mem 2/5, SQL 2) | mem 3/1, SQL 2 (0.11: mem 2/2, SQL 2) | KV 3/1/0, SQL 2 (0.11: KV 8/7/0, SQL 2) | KV 3/1/0, SQL 2 (0.11: KV 2/4/0, SQL 2) |
| invalidate 1 tag | mem 0/2 | KV 2/1/2 (0.11: KV 2/1/3) | mem 0/1, SQL 1 | mem 0/0, SQL 1 | KV 1/0/0, SQL 1 (0.11: KV 2/0/3, SQL 1) | KV 0/0/0, SQL 1 |
| delete key | mem 0/2 | KV 2/0/2 (0.11: KV 2/0/4) | mem 0/2, SQL 0 | mem 0/2, SQL 0 | KV 2/0/2, SQL 0 (0.11: KV 2/0/4, SQL 0) | KV 2/0/2, SQL 0 (0.11: KV 2/0/4, SQL 0) |

Not done, because the counts do not support it:

- **Skipping a set whose value is already stored.** Only a read can tell, and a KV read may be stale: it can show the value being set while a newer one is stored, and the skipped write would leave that newer value to be served. In process memory a write costs nothing to skip.
- **Admission (write only after a second miss).** A first read with tags on `Shared(KV)` is now two puts (nonce and value), a refill one. Admission would have to remember misses, which in KV is itself a write and in an isolate is forgotten with it.

## Errors

Invalid keys produce canonicalization/validation failure. Missing correctness-critical capabilities produce capability/configuration failure. Provider failure MUST remain distinct from absence. A resolved value that the backend refuses to store MUST still be returned to the caller, and the refusal reported, in a correctness-critical cache too: the value is only resolved again. A stored value or key nonce that `getOrSet` cannot read MUST be reported and the resolver run, in a correctness-critical cache too. While the nonce cannot be read, at the start of the lookup or before the write, nothing MUST be stored: a delete on another instance leaves only a missing nonce, which could not be told from one that never existed. `get`, `has`, `set` and `delete` called directly on a correctness-critical service still fail. A failure to read a generation, to invalidate or to remove an entry MUST NOT be hidden this way. During a cached lookup a backend that does not answer within five seconds counts as one that failed, and a write given up this way removes its own entry if it still lands. Telemetry MUST NOT disclose unsafe key/value data.

## Evolution and conformance

Tags/generations are OPTIONAL unless required by a plan. Implementations MUST declare consistency/coherence accurately. New tagged key types require a format-version decision. The decision taken for the per-key nonce: tagged entries are stored under a key that folds in the nonce, which changes the stored key format, and there is deliberately no reader for the previous format (the cache is disposable). Tagged entries written before the change are never read after an upgrade (they go cold and are recomputed), and instances running different versions do not share tagged entries. Conformance MUST cover deterministic bytes, every accepted tagged value, all limits, cycles/reserved tags, TTL, absence/failure, tags, generation races, and multi-instance invalidation.

Traceability: `packages/core/src/cache`; adapter cache tests.
