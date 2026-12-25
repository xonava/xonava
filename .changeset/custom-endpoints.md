---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Custom reads have a wrapper. `defineRead` declares a route once, and `createFrameworkReadHandler(runtime, declaration)` serves it with the runtime that `CRUD()` takes: permission check, rate limit, validated input and output, a row limit, read audit, the field rules of the returned entity, and an optional cache that a write to the named entities clears. `createFrameworkWriteHandler` takes `changes: [entity]`, which clears the cached answers of the entity and then sends its live signals, also on a retry after a crash. Existing options keep working. See `docs/guides/custom-endpoints.md`.
