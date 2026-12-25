# Telemetry

## Scope and requirements

Telemetry records events, safe attributes, durations, and failures without changing functional results. Implementations MUST classify/redact attributes before emission and MUST NOT expose secrets, raw policy facts, or unsafe internal error details. Telemetry failure SHOULD NOT alter committed business state unless the operation explicitly declares telemetry as a required effect.

Each event has stable name, severity, timestamp, and bounded scalar attributes. Non-finite numbers and unsupported attribute values MUST be removed/rejected according to profile; strings MUST respect configured byte limits. Emitters SHOULD freeze/copy events so providers cannot mutate caller state.

### Attribute key redaction

An attribute whose key names a secret MUST have its value replaced by `[REDACTED]` whatever the value type. A key names a secret when, with `_`, `-`, `.` and spaces removed and case ignored, it contains one of `password`, `passwd`, `secret`, `token`, `authorization`, `cookie`, `apikey`, `credential`, `privatekey`, `sessionid`, `session`, `jwt`, `bearer`, `signature`, or when one of its words (split at camelCase boundaries, whitespace, `_`, `.` and `-`) is `auth` or `otp`. The matching is deliberately broad and fail-closed.

The single exception is a token count. A key that matches only because of `token` is a token count when every word containing `token` is exactly `token` or `tokens`, at least one other word is a count word (`max`, `min`, `count`, `counts`, `total`, `used`, `usage`, `limit`, `limits`, `remaining`, `budget`, `num`, `number`, `input`, `output`, `prompt`, `completion`, `cached`, `reasoning`) and no word says the key holds the token itself (`value`, `hash`, `id`, `key`, `text`, `string`, `raw`, `data`, `body`, `secret`, `plain`). The value under a token-count key is kept only when it is a number; any other value type is redacted. Keys that also match another fragment (`sessionTokenCount`), run-together keys (`maxtokens`) and words such as `tokenizer` are not token counts.

## Errors and conformance

Best-effort provider throws/rejections are contained. Validation failure for unsafe/oversized data occurs before emission when required. Conformance covers classification filtering, secret removal, scalar validation, size limits, immutable emission, absent/no-op provider, and synchronous/asynchronous provider failure.

Provider APIs and logging libraries are not normative. Traceability: `packages/core/src/telemetry`; telemetry/redaction tests.

## Core event catalogue

Events carry only primitive attributes. Attribute values never include payloads, secrets, or personal data.

| Event | Emitted by | Attributes |
|---|---|---|
| `operation.completed` | every operation run | `operationKey`, `operationKind`, `operationId`, `outcome` (`success`, `committed_with_effect_failures`, `error`), `durationMs`, `errorCode`?, `correlationId`? |
| `operation.effect.failure` | each best-effort post-commit failure | `operationId`, `phase`, `effectName`, `errorType`, `correlationId`? |
| `audit.read.failure` | the list and detail handlers, for a read audit that could not be written | `phase`, `errorType` |
| `operation.transaction.unavailable` | `preferred` atomicity without transactions | `operationKey` |
| `execution.dispatch` | job dispatcher | `message` plus structured fields (`jobId`, `jobType`, `attempt`, `error`, ...) |
| `execution.schedule` | schedule materializer | `message` plus structured fields |
| `cache.operation.failure` | cache service | `operation`, `hasKey`, `errorType` |
| `feature_flag.evaluated` | `createGuardedFeatureFlagProvider`, the OpenFeature bridge and `createOpenFeatureTelemetryHook` | `flagKey`, `outcome` (`success`, `error`), `source` (`native`, `openfeature`), `valueType`?, `variant`?, `reason`?, `errorCode`?, `durationMs`? (severity `debug` on success, `warn` on error; the flag value and the evaluation context are never emitted) |

Structured log fields are bounded: at most 32 attributes, strings truncated to 1024 UTF-8 bytes on a code-point boundary, non-primitive values dropped. Emission never throws and never changes framework behaviour.

## Distributed tracing

Core has no tracing dependency. It defines `TracingPort` (`@xonava/core/telemetry`) and an adapter implements it; `@xonava/adapters/opentelemetry` ships `createOpenTelemetryTracing(tracer, propagator?)` over `@opentelemetry/api` (an optional peer dependency that no other subpath loads). Tracing is optional everywhere and off by default: pass `tracing` to `createOperationContext` / `createOperationServices`, `dispatchDueJobs`, `dispatchWorkflows`, `materializeDueSchedules`, `deliverOutboxMessage` and `consumeInboxMessage`, and as `tracing` in the HTTP adapter dependencies (`FrameworkAdapterDeps`). Without it core starts no span and adds no field to any record.

```ts
interface TracingPort {
  startSpan(name: string, options: { kind: "internal" | "server" | "producer" | "consumer"; attributes?: Record<string, string | number | boolean>; parent?: SpanHandle | TraceContext }): SpanHandle
  inject(carrier: { traceparent?: string; tracestate?: string }, span?: SpanHandle): void
  extract(carrier: { traceparent?: string; tracestate?: string }): TraceContext | undefined
}
interface SpanHandle { setAttribute(key, value): void; recordError(failure: { code: string; className: string }): void; end(status: "ok" | "error"): void }
```

### Spans

| Span | Kind | Started by | Parent |
|---|---|---|---|
| `xonava.http.request` | server | every call of a framework HTTP handler (reads, writes, declared operations, approvals, bulk, webhooks, governance, machine identity; not the API docs) | the request's `traceparent` for a trusted caller, else none |
| `xonava.operation` | internal | every operation run (a nested run too) | the request span or `traceParent`, else the active context; a nested run: its parent operation's span |
| `xonava.transaction` | internal | each transaction attempt of a standard operation | the operation span |
| `xonava.authorize` | internal | the authorizer call (`authorization.authorize`) | the transaction span, or the operation span without a transaction |
| `xonava.outbox.append` | producer | each outbox record appended by the operation | the transaction span |
| `xonava.outbox.deliver` | consumer | `deliverOutboxMessage`, once the claim yields the envelope | the context in the envelope's `traceContext` |
| `xonava.outbox.publish` | producer | the publisher call inside delivery | the deliver span |
| `xonava.inbox.consume` | consumer | `consumeInboxMessage` | the context in the envelope's `traceContext` |
| `xonava.job.claim` | internal | a job dispatcher tick | none (active context) |
| `xonava.job.run` | consumer | each claimed job | the job's `traceContext` |
| `xonava.workflow.claim` | internal | a workflow dispatcher tick | none (active context) |
| `xonava.workflow.step` | internal | each claimed instance | the instance's `traceContext` |
| `xonava.schedule.run` | producer | each claimed schedule | none (active context) |

A mutation with an outbox append is the tree `operation > transaction > (authorize, outbox.append)`. Atomic-batch operations (D1, and the batch fallback) have the operation span only: their outbox records commit in one provider call, so there is no per-record append span and no `xonava.transaction` / `xonava.authorize` span.

### Attributes

Attribute names are defined once (`SPAN_ATTRIBUTES`) and this list is the complete allowlist: the port wrapper `guardTracing` drops any other key, any non-primitive or non-finite value, and bounds strings to 128 characters.

| Attribute | Value |
|---|---|
| `xonava.http.method`, `xonava.http.route`, `xonava.http.status_code` | the method (`_OTHER` outside the standard set), the handler's route key (never the URL) and the response status |
| `xonava.operation.key`, `xonava.operation.kind` | the definition's key and `read` / `mutation` |
| `xonava.outcome` | `ok` or `error` |
| `xonava.error.code`, `xonava.error.class` | the framework error code (`UNKNOWN` for a non-framework error) and the error's class name; job, workflow and delivery outcomes that are not exceptions use a fixed code such as `JOB_RETRIED`, `WORKFLOW_FAILED`, `DELIVERY_RETRY_SCHEDULED` |
| `xonava.db.dialect` | the persistence provider's dialect |
| `xonava.job.type`, `xonava.job.version` | the job definition |
| `xonava.workflow.type`, `xonava.workflow.version` | the workflow definition |
| `xonava.outbox.event_type` | the outbox record's event type |

Never recorded: URLs, query strings, headers, identifiers (operation, request, job, workflow, schedule, message, aggregate), tenant or actor ids, inputs and payloads, idempotency keys, SQL, and raw error messages. `recordError` receives the code and class name only.

### Propagation

Inside a traced operation, each durable outbox record gets the W3C context of its `xonava.outbox.append` span in `traceContext` (`{ traceparent, tracestate? }`). An atomic batch uses the operation span's context. Internal records (the transactional audit write) are never published and carry none. `traceContext` is an optional field of the outbox record and of `EventEnvelope`; `createEnvelopeFromOutboxRecord` carries it over. It is not part of the idempotency fingerprint.

The delivery stores keep the whole envelope as one JSON document, so `traceContext` needs no column there. The transactional outbox table is deployment-owned and written through your `mapRecord`; the sink passes `record.traceContext` to it, so add a nullable text/JSON column and map it (the integration tests do), then restore the field when you rebuild the record for the relay.

Jobs and workflow instances keep it in a nullable `trace_context` column (migrations `0022` PostgreSQL, `0024` MySQL, `0023` D1):

- A job enqueued from a traced operation takes the operation span's context, carried with the captured execution authority object. Outside an operation, pass `traceContext` on the new job; in a job handler or workflow step it is `context.traceContext`. An explicit value wins.
- A workflow instance takes the context at `start`, the same way. Every step, one resumed by a signal included, is a child of that start context. A child workflow's parent is the step that started it.
- A schedule's occurrence starts a new trace at `xonava.schedule.run`; the job it enqueues continues it. The request that created the schedule is not linked.
- A webhook delivery job continues the trace of the event it delivers.

The context is not part of the idempotency comparison or of the durable execution authority: a replayed enqueue keeps the first context. Existing rows, and a custom store without the field, start new traces.

### Incoming requests

An HTTP caller's `traceparent` is ignored unless you trust it: `trustIncomingTrace: true`, or `(request) => boolean` (only the value `true` trusts; a throwing function does not). An untrusted request starts a new trace and the incoming id is recorded nowhere. Trust callers you control, such as your own gateway: a trusted caller chooses your trace id and sampling flag.

Webhook, governance, machine identity and bulk handlers run their operations through services with their own environment, so they have the request span only unless you give those services the same tracing port.

Format, enforced on every read and write (`parseTraceContext`): `traceparent` is exactly `00-<32 hex>-<16 hex>-<2 hex>` in lower case with a non-zero trace id and parent id; `tracestate` is a valid W3C list of at most 32 members and 512 characters. Anything else is ignored, never thrown, and a malformed `tracestate` alone is dropped. An envelope with no or a malformed context starts a new trace.

### Guarantees

- Tracing never changes a business outcome: every port call is wrapped (`guardTracing`), a throwing or malformed tracer is swallowed, and the operation's result, error, committed state and records are identical to an untraced run.
- A failed operation ends its spans with status `error`; an operation that committed but whose post-commit effects failed ends `ok`.
- The OpenTelemetry bridge leaves a successful span's status unset (OpenTelemetry instrumentation guidance), sets `ERROR` with the framework code as its message on failure, and records an `exception` event with the class name and code.

Traceability: `packages/core/src/telemetry/tracing.ts`; `tracing.test.ts`, `operationTracing.test.ts`, `deliveryTracing.test.ts`, the dispatcher tracing tests, `tracePropagation.test.ts`, `httpTelemetry.test.ts`, the bridge tests and `integration/*/tracePropagation.integration.test.ts` and `traceEndToEnd.integration.test.ts`.

## Metrics

Core has no metrics dependency either. It defines `MetricsPort` (`@xonava/core/telemetry`), and `createOpenTelemetryMetrics(meter)` in `@xonava/adapters/opentelemetry` implements it over an OpenTelemetry meter. Metrics are off until you pass `metrics` to `createOperationContext` / `createOperationServices`, `dispatchDueJobs`, `dispatchWorkflows`, `deliverOutboxMessage`, `new CacheService` and the HTTP adapter dependencies.

```ts
interface MetricsPort {
  // Adds to a counter, or records into a histogram or gauge, as metric.kind says. Synchronous; never awaited.
  record(metric: MetricDefinition, value: number, labels: Readonly<Record<string, string>>): void
}
```

`METRIC_NAMES` defines every metric; `createOpenTelemetryMetrics` creates each instrument with that name and unit.

| Metric | Kind, unit | Labels | Recorded |
|---|---|---|---|
| `xonava.http.request.duration` | histogram, s | `xonava.http.route`, `xonava.http.method`, `xonava.http.status_class` | every framework HTTP handler call (a thrown error is `5xx`) |
| `xonava.operation.duration` | histogram, s | `xonava.operation.key`, `xonava.outcome` (`ok`, `error`) | every operation run |
| `xonava.job.run.duration` | histogram, s | `xonava.job.type`, `xonava.outcome` (the dispatcher's outcome: `succeeded`, `retried`, `dead_letter`, ...) | every claimed job |
| `xonava.job.attempts` | histogram, {attempt} | the same | the attempt number of the run |
| `xonava.job.wait.duration` | histogram, s | the same | due to claim, first attempts only (a claim clears the retry time) |
| `xonava.outbox.delivery.attempts` | histogram, {attempt} | `xonava.event.type`, `xonava.outcome` (the delivery outcome) | every claimed delivery |
| `xonava.outbox.delivery.lag` | histogram, s | the same | from the event's `occurredAt` to the end of the attempt |
| `xonava.workflow.step.duration` | histogram, s | `xonava.workflow.type`, `xonava.outcome` | every claimed instance |
| `xonava.cache.lookups` | counter, {lookup} | `xonava.cache.result` | every `get` and `getOrSet`: `hit`, `miss`, `stale` (invalidated while read), `bypass` (the backend could not be read) |
| `xonava.queue.depth` | gauge, {item} | `xonava.queue` (`jobs`, `workflows`, `outbox`) | `collectQueueMetrics` |
| `xonava.queue.oldest_age` | gauge, s | `xonava.queue` | `collectQueueMetrics`; 0 for an empty queue |
| `xonava.live.connections` | gauge, {connection} | none | open live connections of this process ([live.md](live.md)) |
| `xonava.live.connections.closed` | counter, {connection} | `xonava.outcome`: the close reason, or `client` | every closed live connection |
| `xonava.live.signals` | counter, {signal} | none | every signal sent to a client |
| `xonava.db.duration` | histogram, s | none | reserved; nothing records it yet |

`guardMetrics` wraps every port: it drops a metric outside `METRIC_NAMES`, a label the metric does not declare, a value that is not an identifier (`A-Z a-z 0-9 _ . : / -`, at most 128 characters) and a negative or non-finite number; a label key that reaches 500 distinct values records later new ones as `_OTHER`. A port that throws, rejects or never settles changes no result. No label carries a tenant, user, record id or free text.

### Queue depth and age

```ts
await collectQueueMetrics({ metrics, jobs: { store: jobStore, requester }, workflows: { store: workflowStore }, outbox: { store: deliveryStore } })
```

The application calls it on its own interval; the framework never does. It needs `queueStats` on the job and workflow stores (the shipped pg, MySQL and D1 stores have it) and `listDue` on the delivery store, and refuses a store without them. It counts what is due and not taken, up to `limit` (default 1000, at most 10000; 1000 for the outbox): a depth equal to the limit means "at least". Each read is a range of an index. The oldest age is that of the counted items: exact below the limit for jobs and workflows; for the outbox it is the age of the oldest counted event. A pending workflow is measured from its last update.

Traceability: `telemetry/metrics.ts`, `execution/queueMetrics.ts`; `metrics.test.ts`, `cacheMetrics.test.ts`, the dispatcher, delivery, operation and HTTP tests, `integration/*/traceEndToEnd.integration.test.ts` and the scale suites.

