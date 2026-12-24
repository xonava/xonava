import type { Counter, Gauge, Histogram, Meter } from "@opentelemetry/api"
import type { MetricDefinition, MetricLabels, MetricsPort } from "@xonava/core/telemetry"
import { guardMetrics } from "@xonava/core/telemetry"

/**
 * The core `MetricsPort` over an OpenTelemetry meter. Instruments are created on first use, with the metric's name and unit.
 * The result is guarded (`guardMetrics`), so only the framework's metrics and their bounded labels reach the meter.
 */
export function createOpenTelemetryMetrics(meter: Meter): MetricsPort {
  const instruments = new Map<string, (value: number, labels: Readonly<MetricLabels>) => void>()
  const create = (metric: MetricDefinition): ((value: number, labels: Readonly<MetricLabels>) => void) => {
    const options = { unit: metric.unit }
    if (metric.kind === "counter") {
      const counter: Counter = meter.createCounter(metric.name, options)
      return (value, labels) => counter.add(value, labels)
    }
    const instrument: Histogram | Gauge = metric.kind === "histogram" ? meter.createHistogram(metric.name, options) : meter.createGauge(metric.name, options)
    return (value, labels) => instrument.record(value, labels)
  }
  return guardMetrics(Object.freeze({
    record(metric: MetricDefinition, value: number, labels: Readonly<MetricLabels>): void {
      let record = instruments.get(metric.name)
      if (!record) instruments.set(metric.name, record = create(metric))
      record(value, labels)
    },
  }))
}
