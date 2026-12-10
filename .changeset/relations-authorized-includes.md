---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Relations with authorized includes, additive and opt-in. `defineEntity` accepts `relations` (one-to-one, many-to-one, one-to-many, by key), a per-route `includes` allowlist and `includeLimits`. CRUD list and detail accept an allowlisted `include` parameter: every included entity is authorized by its own read policy, field plan and tenant scope before the root is read, rows its predicates deny are omitted, one budget (depth, relations, queries, fan-out, rows) covers the whole tree and fails closed with 400, and lookups are batched per node. `@xonava/core/operation` adds `createPlanIncludeReader` for plan-constrained reads. OpenAPI documents the `include` parameter and the included shapes; `createCrudClient` takes a typed `include` option. A request with `include` to a route without an allowlist is now 400 instead of ignored. See docs/spec/relations.md.
