---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

OpenTelemetry bridge. Core gains a dependency-free `TracingPort` (`@xonava/core/telemetry`: `startSpan`, `inject`, `extract`, `SpanHandle`, `SPAN_NAMES`, `SPAN_ATTRIBUTES`, `parseTraceContext`) and, when a `tracing` port is configured, starts spans for operations, transactions, authorization, outbox appends, outbox delivery and publishing, inbox consumption, job claim and run, and workflow claim and step. Attributes are an allowlist of low-cardinality `xonava.*` names (operation key and kind, outcome, framework error code and class, dialect, job and workflow type and version, outbox event type); ids, tenants, actors, inputs, idempotency keys, SQL and error messages are never recorded. A tracer that throws never changes an operation's result. Durable outbox records and `EventEnvelope` gain an optional `traceContext` (W3C `traceparent` and `tracestate`, validated on every read, never thrown on); delivery and the inbox continue the producer's trace. No migration: the delivery stores keep the envelope as JSON, and the deployment-owned outbox table stores `record.traceContext` through `mapRecord`.

`@xonava/adapters/opentelemetry` adds `createOpenTelemetryTracing(tracer, propagator?)` over `@opentelemetry/api` (optional peer dependency `^1.9.0`, loaded only by that subpath). `@xonava/testing` adds the trace propagation integration tests. Everything is additive and off unless you pass `tracing`.
