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

A tagged lookup MAY read the key nonce and the tag generations concurrently and MAY read all generations with one `getTagGenerations` call, which MUST answer one generation per requested tag in order; any other answer MUST fail closed. A correctness-critical service MUST NOT depend on tag membership and SHOULD NOT write it. Invalidating several tags MUST attempt every tag and then report the first failure. After a tagged hit's payload read the service re-reads the generations unless `recheckOnHit` is `false`.

A CRUD cache MUST use per-entity and per-row invalidation instead of the tenant-wide `scope` tag only when it can prove that a cached read depends solely on the entity's own rows (no included entity, no read hook, no external search, and every ABAC condition well formed over the entity's own columns); it MUST keep the tenant-wide tag in every other case and when it cannot tell. An explicit entity setting overrides the rule. A read that keeps the tenant-wide tag MUST also carry the per-entity list or row tag, so a write that proved the narrow mode still retires it.

In-flight coalescing MAY combine misses in one service instance. It MUST be bounded and MUST NOT imply cross-process single-flight behavior or provide correctness.

## Errors

Invalid keys produce canonicalization/validation failure. Missing correctness-critical capabilities produce capability/configuration failure. Provider failure MUST remain distinct from absence. Telemetry MUST NOT disclose unsafe key/value data.

## Evolution and conformance

Tags/generations are OPTIONAL unless required by a plan. Implementations MUST declare consistency/coherence accurately. New tagged key types require a format-version decision. The decision taken for the per-key nonce: tagged entries are stored under a key that folds in the nonce, which changes the stored key format, and there is deliberately no reader for the previous format (the cache is disposable). Tagged entries written before the change are never read after an upgrade (they go cold and are recomputed), and instances running different versions do not share tagged entries. Conformance MUST cover deterministic bytes, every accepted tagged value, all limits, cycles/reserved tags, TTL, absence/failure, tags, generation races, and multi-instance invalidation.

Traceability: `packages/core/src/cache`; adapter cache tests.
