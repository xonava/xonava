---
"@xonava/core": minor
"@xonava/adapters": minor
---

One trace from an HTTP request through the outbox, jobs, workflows and schedules, and metrics behind a port. HTTP handlers accept `tracing`, `metrics` and `trustIncomingTrace`; `collectQueueMetrics` reports queue depth and age; `createOpenTelemetryMetrics` implements the metrics port. Jobs and workflow instances store `traceContext` (migration: PostgreSQL 0022, MySQL 0024, D1 0023, which also adds `jobs_waiting_idx`). Nothing is recorded until a port is configured.
