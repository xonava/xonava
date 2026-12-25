import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import {
  MAX_METRIC_LABEL_LENGTH, MAX_METRIC_LABEL_VALUES, METRIC_LABELS, METRIC_NAMES, createNoopMetrics, guardMetrics, recordMetric, startTimer,
  type MetricDefinition, type MetricsPort,
} from "../metrics"
import { assertQueueStatsLimit, collectQueueMetrics, summarizeQueue } from "../../execution/queueMetrics"

function recording() {
  const records: [string, number, Record<string, string>][] = []
  const port: MetricsPort = { record: (metric, value, labels) => { records.push([metric.name, value, { ...labels }]) } }
  return { records, port }
}

describe("metric definitions", () => {
  it("are frozen and carry no label for a tenant, user, record or free text", () => {
    expect(Object.isFrozen(METRIC_NAMES)).toBe(true)
    for (const metric of Object.values(METRIC_NAMES)) {
      expect(Object.isFrozen(metric)).toBe(true)
      expect(Object.isFrozen(metric.labels)).toBe(true)
      for (const label of metric.labels) expect(Object.values(METRIC_LABELS)).toContain(label)
    }
    expect(Object.values(METRIC_LABELS).join(" ")).not.toMatch(/tenant|actor|user|\bid\b|_id|message/)
  })
})

describe("the metric list", () => {
  it("is exactly this: keys, names, kinds, units and labels are a public contract", async () => {
    // Evaluated inside the test, so that mutation testing sees the strings the module is built from.
    vi.resetModules()
    const fresh = await import("../metrics")
    expect(fresh.METRIC_LABELS).toEqual({
      routeKey: "xonava.http.route", httpMethod: "xonava.http.method", statusClass: "xonava.http.status_class",
      operationKey: "xonava.operation.key", outcome: "xonava.outcome", jobType: "xonava.job.type", eventType: "xonava.event.type",
      workflowType: "xonava.workflow.type", cacheResult: "xonava.cache.result", queue: "xonava.queue",
    })
    expect(Object.entries(fresh.METRIC_NAMES).map(([key, metric]) => `${key} ${metric.name} ${metric.kind} ${metric.unit} ${metric.labels.join(",")}`)).toEqual([
      "httpRequestDuration xonava.http.request.duration histogram s xonava.http.route,xonava.http.method,xonava.http.status_class",
      "operationDuration xonava.operation.duration histogram s xonava.operation.key,xonava.outcome",
      "jobRunDuration xonava.job.run.duration histogram s xonava.job.type,xonava.outcome",
      "jobAttempts xonava.job.attempts histogram {attempt} xonava.job.type,xonava.outcome",
      "jobWaitDuration xonava.job.wait.duration histogram s xonava.job.type,xonava.outcome",
      "outboxDeliveryAttempts xonava.outbox.delivery.attempts histogram {attempt} xonava.event.type,xonava.outcome",
      "outboxDeliveryLag xonava.outbox.delivery.lag histogram s xonava.event.type,xonava.outcome",
      "workflowStepDuration xonava.workflow.step.duration histogram s xonava.workflow.type,xonava.outcome",
      "cacheLookups xonava.cache.lookups counter {lookup} xonava.cache.result",
      "queueDepth xonava.queue.depth gauge {item} xonava.queue",
      "queueOldestAge xonava.queue.oldest_age gauge s xonava.queue",
      "liveConnections xonava.live.connections gauge {connection} ",
      "liveConnectionsClosed xonava.live.connections.closed counter {connection} xonava.outcome",
      "liveSignals xonava.live.signals counter {signal} ",
      "databaseDuration xonava.db.duration histogram s ",
    ])
  })

  it("accepts a label value of the longest length and one made of every allowed character, and only whole values", () => {
    const { records, port } = recording()
    const metrics = guardMetrics(port)
    const put = (value: string) => { records.length = 0; metrics.record(METRIC_NAMES.queueDepth, 0, { "xonava.queue": value }); return records[0]![2]["xonava.queue"] }
    expect(put("x".repeat(MAX_METRIC_LABEL_LENGTH))).toHaveLength(MAX_METRIC_LABEL_LENGTH)
    expect(put("Az09_.:/-")).toBe("Az09_.:/-")
    expect(put("ab c")).toBeUndefined()
    expect(put("c ab")).toBeUndefined()
    expect(createNoopMetrics().record(METRIC_NAMES.queueDepth, 1, {})).toBeUndefined()
  })
})

describe("guardMetrics", () => {
  const lookups = METRIC_NAMES.cacheLookups

  it("drops a metric it does not define, a copy of one included", () => {
    const { records, port } = recording()
    const metrics = guardMetrics(port)
    for (const forged of [{ ...lookups }, JSON.parse(JSON.stringify(lookups)) as MetricDefinition, { name: "x", kind: "counter", unit: "1", labels: ["tenant"] } as never]) metrics.record(forged, 1, {})
    expect(records).toEqual([])
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, "1" as never])("drops the value %s", (value) => {
    const { records, port } = recording()
    guardMetrics(port).record(lookups, value, {})
    expect(records).toEqual([])
  })

  it("keeps only the labels the metric declares, with identifier values", () => {
    const { records, port } = recording()
    const metrics = guardMetrics(port)
    metrics.record(METRIC_NAMES.operationDuration, 1, { "xonava.operation.key": "orders.create", "xonava.outcome": "ok", "xonava.queue": "jobs", tenant: "t-1" } as never)
    expect(records[0]![2]).toEqual({ "xonava.operation.key": "orders.create", "xonava.outcome": "ok" })
    for (const hostile of ["with space", "", "x".repeat(MAX_METRIC_LABEL_LENGTH + 1), "a\nb", "a@b.test", 5, {}, undefined]) {
      records.length = 0
      metrics.record(lookups, 1, { "xonava.cache.result": hostile as never })
      expect(records[0]![2]).toEqual({})
    }
  })

  it("stops accepting new values of a label that does not stop growing", () => {
    const { records, port } = recording()
    const metrics = guardMetrics(port)
    const label = (value: string) => { metrics.record(METRIC_NAMES.queueDepth, 1, { "xonava.queue": value }); return records.at(-1)![2]["xonava.queue"] }
    for (let index = 0; index < MAX_METRIC_LABEL_VALUES; index += 1) expect(label(`q${index}`)).toBe(`q${index}`)
    expect(label("one-more")).toBe("_OTHER")
    expect(label("q0")).toBe("q0")
  })

  it.each([
    ["throws", () => { throw new Error("down") }],
    ["rejects", () => Promise.reject(new Error("down"))],
    ["never settles", () => new Promise<never>(() => undefined)],
  ])("is not affected by a port that %s", async (_name, answer) => {
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    expect(() => recordMetric({ record: answer as never }, lookups, 1, {})).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 10))
    process.off("unhandledRejection", unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("wraps a port once and leaves the no-op and an absent port alone", () => {
    const { port } = recording()
    expect(guardMetrics(port)).toBe(guardMetrics(port))
    expect(guardMetrics(undefined)).toBe(createNoopMetrics())
    expect(guardMetrics(createNoopMetrics())).toBe(createNoopMetrics())
    expect(() => recordMetric(undefined, lookups, 1, {})).not.toThrow()
  })

  it("times in seconds and never negative", () => {
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(1000).mockReturnValueOnce(3500).mockReturnValueOnce(10)
    const elapsed = startTimer()
    expect(elapsed()).toBe(2.5)
    expect(elapsed()).toBe(0)
    now.mockRestore()
  })
})

describe("queue metrics", () => {
  const now = new Date("2026-10-01T00:00:10.000Z")
  const at = (seconds: number) => new Date(now.getTime() - seconds * 1000)

  it("summarizes the count up to the limit and the oldest due time", () => {
    expect(summarizeQueue([], 5)).toEqual({ depth: 0, oldestDueAt: null })
    expect(summarizeQueue([at(1), at(9), at(3)], 2)).toEqual({ depth: 2, oldestDueAt: at(9) })
  })

  it.each([0, -1, 1.5, 10_001, Number.NaN])("refuses the limit %s", (limit) => {
    expect(() => assertQueueStatsLimit(limit)).toThrow(ConfigurationError)
    expect(() => assertQueueStatsLimit(limit)).toThrow(/from 1 to 10000/)
  })

  it("accepts both ends of the range, and keeps the first of two equally old items", () => {
    expect(() => assertQueueStatsLimit(1)).not.toThrow()
    expect(() => assertQueueStatsLimit(10_000)).not.toThrow()
    const first = at(5)
    expect(summarizeQueue([first, at(5)], 5).oldestDueAt).toBe(first)
  })

  it("refuses a bad limit before it reads anything, reads nothing it was not given, and omits an absent reach", async () => {
    const jobs = vi.fn(async () => ({ depth: 0, oldestDueAt: null }))
    const requester = { scope: "platform", actorId: "worker" } as const
    await expect(collectQueueMetrics({ metrics: recording().port, limit: 0, jobs: { store: { queueStats: jobs }, requester } })).rejects.toThrow(ConfigurationError)
    expect(jobs).not.toHaveBeenCalled()
    await expect(collectQueueMetrics({ metrics: recording().port, now, jobs: { store: { queueStats: jobs }, requester } })).resolves.toEqual({ jobs: { depth: 0, oldestDueAt: null } })
    expect(Object.keys((jobs.mock.calls[0] as unknown as [object])[0])).toEqual(["requester", "limit", "now"])
    await expect(collectQueueMetrics({ metrics: recording().port })).resolves.toEqual({})
  })

  it("records depth and age for each queue given", async () => {
    const { records, port } = recording()
    const jobs = vi.fn(async () => ({ depth: 2, oldestDueAt: at(4) }))
    const workflows = vi.fn(async () => ({ depth: 0, oldestDueAt: null }))
    const listDue = vi.fn(async () => [{ envelope: { occurredAt: at(2).toISOString() } }, { envelope: { occurredAt: at(8).toISOString() } }] as never)
    const requester = { scope: "platform", actorId: "worker" } as const
    const snapshot = await collectQueueMetrics({ metrics: port, now, limit: 5000, jobs: { store: { queueStats: jobs }, requester, reach: "all-tenants" }, workflows: { store: { queueStats: workflows } }, outbox: { store: { listDue } } })
    expect(jobs).toHaveBeenCalledWith({ requester, reach: "all-tenants", limit: 5000, now })
    expect(workflows).toHaveBeenCalledWith({ limit: 5000 })
    expect(listDue).toHaveBeenCalledWith({ limit: 1000, now })
    expect(snapshot.outbox).toEqual({ depth: 2, oldestDueAt: at(8) })
    expect(records).toEqual([
      ["xonava.queue.depth", 2, { "xonava.queue": "jobs" }], ["xonava.queue.oldest_age", 4, { "xonava.queue": "jobs" }],
      ["xonava.queue.depth", 0, { "xonava.queue": "workflows" }], ["xonava.queue.oldest_age", 0, { "xonava.queue": "workflows" }],
      ["xonava.queue.depth", 2, { "xonava.queue": "outbox" }], ["xonava.queue.oldest_age", 8, { "xonava.queue": "outbox" }],
    ])
  })

  it.each([
    ["jobs", { jobs: { store: {}, requester: { scope: "platform", actorId: "w" } } }, /job store that implements queueStats/],
    ["workflows", { workflows: { store: {} } }, /workflow store that implements queueStats/],
    ["outbox", { outbox: { store: {} } }, /delivery store that implements listDue/],
  ])("refuses a %s store that cannot answer", async (_queue, args, message) => {
    await expect(collectQueueMetrics({ metrics: recording().port, ...args } as never)).rejects.toThrow(message)
  })
})
