---
"@xonava/adapters": patch
---

Fix `reportError` on the Hono, Fetch, Next.js, Express and Fastify adapters never firing for errors raised inside the CRUD and write handlers. Those handlers answered their own errors with a module-level handler that had no reporter, so 401, 403, 500 and 5xx refusals were silent to the application. The adapter now hands its reporter to the handler for the request it serves, so list, detail, create, update, delete, write-handler and idempotent-replay-recovery errors reach it. What is reported is unchanged and now documented: unexpected errors, and framework errors answered 5xx, 401 or 403. A reporter that throws or rejects no longer changes the response. Response bodies and messages are unchanged.
