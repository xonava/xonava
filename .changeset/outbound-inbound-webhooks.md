---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Webhooks (`@xonava/core/webhooks`): signed (Standard Webhooks) outbound delivery fed by the outbox, with retries, replay,
auto-pause and protection against requests to internal addresses; a verified, deduplicated inbound receiver; HTTP routes;
PostgreSQL, MySQL and D1 stores. Apply migration 0020 (PostgreSQL), 0022 (MySQL) or 0021 (D1). `webhookRouteContracts()` returns the route contracts keyed by action, for OpenAPI and `createOperationClient`.
