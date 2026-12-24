---
"@xonava/core": minor
"@xonava/adapters": minor
---

Fewer backend writes per cached value, with no weaker invalidation. Counts per operation are in `docs/spec/cache.md`.

- **`KvCacheAdapter`:** a set is one put instead of two (the revision moved into the value), a delete one delete instead of two, an expired read no longer deletes, and `deleteTag` of a tag without a list writes nothing. Tag lists are kept. 0.11 and 0.12 processes can share a namespace.
- **`SharedGenerationCacheAdapter`:** a best-effort service writes no tag lists (a filled read with three tags over KV is 2 puts instead of 7). Its `invalidateTag` now throws if the generation cannot be advanced, instead of relying on the lists.
- **`InMemoryCacheAdapter`:** writes no tag lists for `getOrSet` entries, so `adapter.getTagKeys` and `adapter.deleteTag` no longer see them.
- **All adapters:** a key nonce lives ten value lifetimes, so a refill writes the value only. A custom adapter keeps its behaviour unless it declares the new optional capability `generationsDecideValidity`.
