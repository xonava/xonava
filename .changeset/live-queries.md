---
"@xonava/core": minor
"@xonava/adapters": minor
---

Live queries (opt-in): clients that show an entity are told when it changes. With `live: { bus }` in the `CRUD()` runtime, every committed create, update, delete and bulk import batch signals the entity's list and records, after the cache is invalidated. `defineEntityLiveTopics([entityLiveAccess(definition, runtime)])` serves the topics, and only to callers who may read the list or that record. Other writes signal with the `live` option of `createFrameworkWriteHandler`, `liveEntities` of `createApprovalHandlers`, or `liveChangeEffect` in an operation; `invalidateEntityCache` retires an entity's cached answers first. The new `@xonava/core/live-client` is a browser client without dependencies that connects again, subscribes again and says when to read.

Fixed: an update or delete whose URL spelled the record's id in another letter case left the cached detail answer of the stored id in place. A bulk row target may have an `endBatch`.
