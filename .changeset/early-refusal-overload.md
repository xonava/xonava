---
"@xonava/adapters": minor
---

Refusals before the body, and opt-in overload protection.

- **Write handlers read the body after authentication, scope admission, CSRF, route permission and the rate limit** (audit H12). A 401, 403 or 429 now wins over a 400 or 415 about the body; a declared `Content-Length` above the limit is still 413 first, and steps that run before the body is read cannot read past the route's limit. Express and Fastify adapters no longer buffer a body the handler never reads; a large unread body closes the connection. Restore an early read for a route by declaring `readsRequestBody` (request normalization) or `csrfReadsRequestBody` (adapter dependencies), which is also required when those steps read the body.
- `assertValidCsrf` may return a promise, and it is awaited. Before, a returned promise was ignored.
- `createOverloadProtection` (opt-in, `overload` on every adapter) refuses with 503 and `Retry-After` while in-flight requests or database waits pass your limits, keeps a reserve for essential routes and never refuses health paths. Streamed responses hold a slot until they end; an idle limit (and an optional total limit) frees stalled ones.
