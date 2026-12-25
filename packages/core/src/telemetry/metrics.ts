import { absorbRejection } from "./tracing"

/** The label keys a metric may carry. Every one takes a bounded, application-defined vocabulary: never a tenant, user, record id or free text. */
export const METRIC_LABELS = Object.freeze({
  routeKey: "xonava.http.route",
  httpMethod: "xonava.http.method",
  statusClass: "xonava.http.status_class",
  operationKey: "xonava.operation.key",
  outcome: "xonava.outcome",
  jobType: "xonava.job.type",
  eventType: "xonava.event.type",
  workflowType: "xonava.workflow.type",
  cacheResult: "xonava.cache.result",
  queue: "xonava.queue",
} as const)

export type MetricLabelKey = (typeof METRIC_LABELS)[keyof typeof METRIC_LABELS]
export type MetricLabels = Partial<Record<MetricLabelKey, string>>

export interface MetricDefinition {
  readonly name: string
  readonly kind: "counter" | "histogram" | "gauge"
  /** UCUM unit, as OpenTelemetry writes it. */
  readonly unit: string
  readonly labels: readonly MetricLabelKey[]
}

function define(name: string, kind: MetricDefinition["kind"], unit: string, ...labels: MetricLabelKey[]): MetricDefinition {
  return Object.freeze({ name, kind, unit, labels: Object.freeze(labels) })
}

const L = METRIC_LABELS

/** Every metric the framework records. A recorder accepts these objects and no other, a copy of one included. */
export const METRIC_NAMES = Object.freeze({
  httpRequestDuration: define("xonava.http.request.duration", "histogram", "s", L.routeKey, L.httpMethod, L.statusClass),
  operationDuration: define("xonava.operation.duration", "histogram", "s", L.operationKey, L.outcome),
  jobRunDuration: define("xonava.job.run.duration", "histogram", "s", L.jobType, L.outcome),
  jobAttempts: define("xonava.job.attempts", "histogram", "{attempt}", L.jobType, L.outcome),
  /** From the time the job was due to the time a worker claimed it. */
  jobWaitDuration: define("xonava.job.wait.duration", "histogram", "s", L.jobType, L.outcome),
  outboxDeliveryAttempts: define("xonava.outbox.delivery.attempts", "histogram", "{attempt}", L.eventType, L.outcome),
  /** From the time the record occurred to the end of the delivery attempt. */
  outboxDeliveryLag: define("xonava.outbox.delivery.lag", "histogram", "s", L.eventType, L.outcome),
  workflowStepDuration: define("xonava.workflow.step.duration", "histogram", "s", L.workflowType, L.outcome),
  cacheLookups: define("xonava.cache.lookups", "counter", "{lookup}", L.cacheResult),
  queueDepth: define("xonava.queue.depth", "gauge", "{item}", L.queue),
  queueOldestAge: define("xonava.queue.oldest_age", "gauge", "s", L.queue),
  liveConnections: define("xonava.live.connections", "gauge", "{connection}"),
  /** The outcome is why it closed: a name of `LIVE_CLOSE_CODES`, or `client`. */
  liveConnectionsClosed: define("xonava.live.connections.closed", "counter", "{connection}", L.outcome),
  liveSignals: define("xonava.live.signals", "counter", "{signal}"),
  /** Reserved for database time; nothing records it yet. */
  databaseDuration: define("xonava.db.duration", "histogram", "s"),
})

/**
 * The metrics port. `record` adds `value` to a counter, or records it in a histogram or gauge, as `metric.kind` says.
 * It is called synchronously and never awaited.
 */
export interface MetricsPort {
  record(metric: MetricDefinition, value: number, labels: Readonly<MetricLabels>): void
}

export const MAX_METRIC_LABEL_LENGTH = 128
/** Distinct values one port accepts per label key. A vocabulary that outgrows it is not bounded; later values are `_OTHER`. */
export const MAX_METRIC_LABEL_VALUES = 500

const LABEL_VALUE = /^[A-Za-z0-9_.:/-]+$/
const KNOWN_METRICS: ReadonlySet<MetricDefinition> = new Set(Object.values(METRIC_NAMES))
const NOOP_METRICS: MetricsPort = Object.freeze({ record: () => undefined })
const guardedPorts = new WeakMap<MetricsPort, MetricsPort>()

export function createNoopMetrics(): MetricsPort {
  return NOOP_METRICS
}

/**
 * Wraps a port so it can never throw, never receives a metric outside `METRIC_NAMES`, a label the metric does not declare,
 * a value that is not an identifier of at most `MAX_METRIC_LABEL_LENGTH` characters, or a number that is negative or not
 * finite. The wrapper is memoised per port. `undefined` (and the no-op port) is returned unwrapped.
 */
export function guardMetrics(port: MetricsPort | undefined): MetricsPort {
  if (port === undefined || port === NOOP_METRICS) return NOOP_METRICS
  const existing = guardedPorts.get(port)
  if (existing) return existing
  const seen = new Map<MetricLabelKey, Set<string>>()
  const bounded = (key: MetricLabelKey, value: unknown): string | undefined => {
    if (typeof value !== "string" || value.length > MAX_METRIC_LABEL_LENGTH || !LABEL_VALUE.test(value)) return undefined
    let values = seen.get(key)
    if (!values) seen.set(key, values = new Set())
    if (values.has(value)) return value
    if (values.size >= MAX_METRIC_LABEL_VALUES) return "_OTHER"
    values.add(value)
    return value
  }
  const guarded: MetricsPort = Object.freeze({
    record(metric: MetricDefinition, value: number, labels: Readonly<MetricLabels>): void {
      try {
        if (!KNOWN_METRICS.has(metric) || !Number.isFinite(value) || value < 0) return
        const safe: MetricLabels = {}
        for (const key of metric.labels) {
          const accepted = bounded(key, labels[key])
          if (accepted !== undefined) safe[key] = accepted
        }
        absorbRejection(port.record(metric, value, safe))
      // Stryker disable next-line BlockStatement: metrics are observational; a failed record changes nothing either way.
      } catch { /* metrics are observational */ }
    },
  })
  guardedPorts.set(port, guarded)
  return guarded
}

/** Records one value through the guard. Does nothing without a port. */
export function recordMetric(port: MetricsPort | undefined, metric: MetricDefinition, value: number, labels: Readonly<MetricLabels>): void {
  if (port !== undefined) guardMetrics(port).record(metric, value, labels)
}

/** Starts a duration on the monotonic clock. The returned function gives the seconds since. */
export function startTimer(): () => number {
  const started = performance.now()
  return () => Math.max(0, performance.now() - started) / 1000
}
