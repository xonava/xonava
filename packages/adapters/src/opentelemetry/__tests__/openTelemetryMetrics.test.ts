import { describe, expect, it } from "vitest"
import type { Meter } from "@opentelemetry/api"
import { METRIC_NAMES } from "@xonava/core/telemetry"
import { createOpenTelemetryMetrics } from "../openTelemetryMetrics"

function fakeMeter() {
  const created: string[] = []
  const recorded: unknown[][] = []
  const instrument = (kind: string) => (name: string, options: { unit: string }) => {
    created.push(`${kind}:${name}:${options.unit}`)
    const write = (value: number, labels: object) => { recorded.push([name, value, labels]) }
    return { add: write, record: write }
  }
  const meter = { createCounter: instrument("counter"), createHistogram: instrument("histogram"), createGauge: instrument("gauge") } as unknown as Meter
  return { meter, created, recorded }
}

describe("createOpenTelemetryMetrics", () => {
  it("creates each instrument once, of its kind and unit, and records the allowed labels", () => {
    const { meter, created, recorded } = fakeMeter()
    const metrics = createOpenTelemetryMetrics(meter)
    metrics.record(METRIC_NAMES.cacheLookups, 1, { "xonava.cache.result": "hit" })
    metrics.record(METRIC_NAMES.cacheLookups, 1, { "xonava.cache.result": "miss" })
    metrics.record(METRIC_NAMES.operationDuration, 0.5, { "xonava.operation.key": "a.b", "xonava.outcome": "ok" })
    metrics.record(METRIC_NAMES.queueDepth, 3, { "xonava.queue": "jobs" })
    expect(created).toEqual(["counter:xonava.cache.lookups:{lookup}", "histogram:xonava.operation.duration:s", "gauge:xonava.queue.depth:{item}"])
    expect(recorded.map((entry) => entry[1])).toEqual([1, 1, 0.5, 3])
    expect(recorded[2]![2]).toEqual({ "xonava.operation.key": "a.b", "xonava.outcome": "ok" })
  })

  it("is unaffected by a meter that throws", () => {
    const metrics = createOpenTelemetryMetrics({ createCounter: () => { throw new Error("down") } } as unknown as Meter)
    expect(() => metrics.record(METRIC_NAMES.cacheLookups, 1, {})).not.toThrow()
  })
})
