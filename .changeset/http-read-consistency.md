---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

HTTP reads can ask for `bounded-stale`. The list and detail routes take `consistency=bounded-stale&maxLagMs=<ms>` next to the existing `strong`, `session` and `eventual`. Each route declares what it accepts in the entity's new `readConsistency` (`list` and `detail`: `allow`, `minLagMs`, `fallbackToPrimary`): a class outside `allow`, a bound below `minLagMs`, a malformed or negative bound, `transaction` and any `fallbackToPrimary` from the caller are 400, and the fallback is the route's alone. A bound no replica can prove is a retryable 503 (`READ_LAG_EXCEEDED`, `READ_LAG_UNKNOWN`, with `Retry-After`). A read that declared a class reports what served it in `x-xonava-read-source`, `x-xonava-read-lag-ms` and `x-xonava-read-fallback` (and `ListResult.readSource` / `ReadSourceReport` in core). `CRUD()` takes an optional `resolveReadPersistence` to route a declared read through `TrustedPersistenceRouter.resolveRead`. Included relations are read through that same persistence and class, so one response comes from one source; an included entity whose own read route does not accept the class or bound makes the request a 400. OpenAPI documents the parameter with the route's enum and bounds, the headers and the 503 codes. Additive and opt-in: a route that declares nothing accepts exactly the three classes it did before.

Behaviour changes to be aware of:

- Typed client: `consistency` is no longer part of the list query (`CrudDefaultListQuery`); pass it in the read options (`{ consistency }`), where it is checked against the route's policy before the request is sent. Results now carry `readSource`.
- A read that declares a class bypasses the response cache (it is neither served from nor stored in it), so the headers always describe the read that ran.
- The detail route now honours `consistency` (it previously ignored it) and validates it like the list route.
