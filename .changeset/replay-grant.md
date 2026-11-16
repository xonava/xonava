---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

New `issueReplayGrant(plan, key)` and `assertReplayGrant` in `@xonava/core/events`. `InboxPort.replay()` now accepts `grant`, a frozen, core-registered `ReplayGrant` bound to one inbox key and an issued mutation `AuthorizedExecutionPlan`. It must be issued for the same execution scope as the inbox key (otherwise `ForbiddenError`). The PG, MySQL and D1 inbox stores verify it, and a plain, spread, JSON-copied, prototype-derived or cast object is refused. The `authorized: true` boolean is deprecated and is removed in 0.5.0. Until then it is accepted when no grant is given, and a request with neither fails closed.
