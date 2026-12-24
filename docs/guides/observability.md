# Observability

Tracing and metrics are ports: core depends on no vendor, and nothing is recorded until you pass one. The
[telemetry spec](../spec/telemetry.md) lists every span, attribute, metric and label.

## Wire OpenTelemetry

```ts
import { metrics, trace } from "@opentelemetry/api"
import { createOpenTelemetryMetrics, createOpenTelemetryTracing } from "@xonava/adapters/opentelemetry"

const observe = {
  tracing: createOpenTelemetryTracing(trace.getTracer("app")),
  metrics: createOpenTelemetryMetrics(metrics.getMeter("app")),
}
```

Give the same ports to every place that does work:

```ts
const adapterDeps = { ...deps, ...observe, trustIncomingTrace: (request: Request) => fromMyGateway(request) }
await dispatchDueJobs({ ...jobArgs, ...observe })
await dispatchWorkflows({ ...workflowArgs, ...observe })
await materializeDueSchedules({ ...scheduleArgs, tracing: observe.tracing })
await deliverOutboxMessage({ ...deliveryArgs, ...observe })
const cache = new CacheService({ adapter, metrics: observe.metrics })
```

## One trace

A request, its operation, the outbox delivery, the jobs and workflow steps they start share one trace. Three things are yours:

1. Persist `record.traceContext` in your outbox table, and put it back on the record the relay reads.
2. In your publisher, pass `envelope.traceContext` on the job you enqueue. In a job handler or workflow step, pass
   `context.traceContext` when you enqueue or start without an operation's captured authority.
3. Trust an incoming `traceparent` only from callers you control; the default is not to.

## Queues

Call `collectQueueMetrics` from one instance on an interval, for example every 30 seconds:

```ts
await collectQueueMetrics({ metrics: observe.metrics, jobs: { store: jobStore, requester }, workflows: { store: workflowStore }, outbox: { store: deliveryStore } })
```

Alert on `xonava.queue.oldest_age` rather than depth: depth stops at the limit of the call, age keeps growing.

## Failure

A port that throws, rejects or hangs changes no result. Ports are called synchronously and never awaited, so buffer and
export in the background, as OpenTelemetry SDKs do.
