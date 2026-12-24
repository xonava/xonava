---
"@xonava/core": minor
"@xonava/adapters": minor
---

One trace from an HTTP request through the outbox, jobs, workflows and schedules. HTTP handlers accept `tracing` and `trustIncomingTrace`; jobs and workflow instances store `traceContext` (migration: PostgreSQL 0022, MySQL 0024, D1 0023). Tracing stays off until a port is configured.
