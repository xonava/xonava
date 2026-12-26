---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

One call, one endpoint or one domain. `createApplication({ runtime, entities, reads, mutations, openapi? })` serves everything you declare and returns `handle`, `handlers`, `routes`, `openapi` and `clientContracts`; no route binding is written by hand. `defineRead` with `createReadHandler(runtime, read)` and `defineMutation` with `createMutationHandler(runtime, mutation)` build one route in the same way; `bindRoute` and `bindEntity` make their bindings. A mutation's `changes: [entity]` clears the cached answers of the entity and then sends its live signals, also on a retry after a crash. See `docs/guides/choose-your-level.md` and `docs/guides/custom-endpoints.md`.

`flag` and `quota` are settings of an entity (every route, or each), a read and a mutation. The runtime supplies `featureFlags` and `quota`; a declared one without its service is refused at startup.

Every route is admitted by one function in one order: input target, session and scope, CSRF, permission, flag, rate limit, quota.

Breaking changes (old -> new):

- `createFrameworkWriteHandler({ ... })` -> `createMutationHandler(runtime, defineMutation({ contract, moduleKey, action, operation, toInput, ... }))`. `definition` -> `operation`, `validation` -> `contract`, `resolveInput` -> `toInput`, `resolveExistingRecord` -> `loadExisting`, `resolveResourceIdentity` -> `resource`, `recoverCommittedResponse` -> `recover`, `rateLimit: { config, key }` -> `rateLimit: { max, timeWindow, consistency, key }`, `invalidateTags` and `live.changed` -> `changes`, `toResponse` -> the contract's `output` and `successStatus`. The function's other exported types and helpers are no longer public.
- A route binding of a write was looked up by `routeKey` or the action -> by the `operationId` of its contract. `bindRoute(runtime, mutation)` makes it.
- `getRateLimitStore` as an argument of the write handler -> `adapterDeps.getRateLimitStore` only.
- A rate-limit counter had the module and the action in its key -> `<scope>:<module>:crud:<route>:...` or `<scope>:<module>:route:<operationId>:...`. Running counters start again once.
- A caller whom no policy lets read an entity got an empty list or an empty relation -> 403.
- A list answered some wrong query parameters (400) after the session check -> before it, as every other route.
- Two operations with one action could replay each other's answer under one `Idempotency-Key` -> 409.
- `CRUD()` accepted a write route without `createIdempotencyPort`, and an atomic rate limit without `getRateLimitStore`, and failed on the first request -> refused at startup.
