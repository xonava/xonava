import { describe, expect, it } from "vitest"
import type { SpanHandle, StartSpanOptions, TracingPort } from "@xonava/core/telemetry"
import { jobTracing, observeHttpHandlers, observeHttpRequest, operationTracing, type HttpObservability } from "../httpTelemetry"
import { assertFrameworkAdapterDeps } from "../../server/frameworkAdapterDeps"

const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"

interface Recorded { name: string; options: StartSpanOptions; attributes: Record<string, unknown>; status?: string; errors: unknown[] }

function recording() {
  const spans: Recorded[] = []
  const port: TracingPort = {
    startSpan(name, options): SpanHandle {
      const span: Recorded = { name, options, attributes: { ...options.attributes }, errors: [] }
      spans.push(span)
      return { setAttribute: (key, value) => { span.attributes[key] = value }, recordError: (failure) => { span.errors.push(failure) }, end: (status) => { span.status = status } }
    },
    inject: (carrier) => { carrier.traceparent = traceparent },
    extract: (carrier) => (carrier.traceparent === undefined ? undefined : { ...carrier, traceparent: carrier.traceparent }),
  }
  return { spans, port }
}

const request = (headers: Record<string, string> = {}, method = "POST") => new Request("https://host.test/items/id-SECRET?token=query-SECRET", { method, headers: { authorization: "Bearer header-SECRET", ...headers } })
const ok = async () => new Response("{}", { status: 201 })

async function parentOf(options: HttpObservability, headers: Record<string, string>) {
  const { spans, port } = recording()
  await observeHttpRequest({ ...options, tracing: port }, request(headers), "items.create", ok)
  return spans[0]!.options.parent
}

describe("observeHttpRequest", () => {
  it("records the method, route key and status, and nothing else of the request", async () => {
    const { spans, port } = recording()
    let handed: SpanHandle | undefined
    const response = await observeHttpRequest({ tracing: port }, request(), "items.create", async (span) => { handed = span; return ok() })
    expect(response.status).toBe(201)
    expect(handed).toBeDefined()
    expect(spans[0]).toMatchObject({ name: "xonava.http.request", status: "ok", options: { kind: "server" } })
    expect(spans[0]!.attributes).toEqual({ "xonava.http.method": "POST", "xonava.http.route": "items.create", "xonava.http.status_code": 201, "xonava.outcome": "ok" })
    expect(JSON.stringify(spans)).not.toContain("SECRET")
  })

  it("records a method outside the known set as _OTHER", async () => {
    const { spans, port } = recording()
    await observeHttpRequest({ tracing: port }, request({}, "PROPFIND"), "items.create", ok)
    expect(spans[0]!.attributes["xonava.http.method"]).toBe("_OTHER")
  })

  it("marks a 5xx response and a thrown error as failed, and rethrows", async () => {
    const { spans, port } = recording()
    await observeHttpRequest({ tracing: port }, request(), "r", async () => new Response("", { status: 503 }))
    await observeHttpRequest({ tracing: port }, request(), "r", async () => new Response("", { status: 404 }))
    await expect(observeHttpRequest({ tracing: port }, request(), "r", async () => { throw new TypeError("boom-SECRET") })).rejects.toThrow("boom-SECRET")
    expect(spans.map((span) => span.status)).toEqual(["error", "ok", "error"])
    expect(spans[0]!.attributes).toMatchObject({ "xonava.error.code": "HTTP_SERVER_ERROR", "xonava.http.status_code": 503 })
    expect(JSON.stringify(spans)).not.toContain("SECRET")
  })

  it("ignores an incoming traceparent unless the application trusts the caller", async () => {
    const headers = { traceparent }
    expect(await parentOf({}, headers)).toBeUndefined()
    expect(await parentOf({ trustIncomingTrace: false }, headers)).toBeUndefined()
    expect(await parentOf({ trustIncomingTrace: () => false }, headers)).toBeUndefined()
    expect(await parentOf({ trustIncomingTrace: () => { throw new Error("down") } }, headers)).toBeUndefined()
    // Only the boolean true trusts: a promise or another truthy value does not.
    expect(await parentOf({ trustIncomingTrace: (() => Promise.resolve(true)) as never }, headers)).toBeUndefined()
    expect(await parentOf({ trustIncomingTrace: "yes" as never }, headers)).toBeUndefined()
    expect(await parentOf({ trustIncomingTrace: true }, headers)).toEqual({ traceparent })
    expect(await parentOf({ trustIncomingTrace: (incoming) => incoming.method === "POST" }, { traceparent, tracestate: "a=1" })).toEqual({ traceparent, tracestate: "a=1" })
  })

  it.each([
    "garbage",
    `00-${"0".repeat(32)}-b7ad6b7169203331-01`,
    "00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01",
    "ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    traceparent.toUpperCase(),
    `${traceparent}-extra`,
    `${traceparent}, ${traceparent}`,
    "x".repeat(10_000),
  ])("starts a new trace for the hostile traceparent %j from a trusted caller", async (hostile) => {
    expect(await parentOf({ trustIncomingTrace: true }, { traceparent: hostile })).toBeUndefined()
  })

  it("drops a malformed tracestate and keeps the context", async () => {
    expect(await parentOf({ trustIncomingTrace: true }, { traceparent, tracestate: "not a list;;" })).toEqual({ traceparent })
  })

  it("only calls through without a port, and a throwing port changes nothing", async () => {
    let handed: unknown = "unset"
    await observeHttpRequest({}, request(), "r", async (span) => { handed = span; return ok() })
    expect(handed).toBeUndefined()
    const throwing: TracingPort = { startSpan: () => { throw new Error("down") }, inject: () => { throw new Error("down") }, extract: () => { throw new Error("down") } }
    const response = await observeHttpRequest({ tracing: throwing, trustIncomingTrace: true }, request({ traceparent }), "r", ok)
    expect(response.status).toBe(201)
  })
})

describe("handler helpers", () => {
  it("passes the port and the span to an operation context only when they exist", () => {
    const { port } = recording()
    const span = port.startSpan("x", { kind: "internal" })
    expect(operationTracing({}, undefined)).toEqual({})
    expect(operationTracing({ tracing: port }, span)).toEqual({ tracing: port, traceParent: span })
  })

  it("gives a job the request's context, or nothing", () => {
    const { port } = recording()
    const span = port.startSpan("x", { kind: "internal" })
    expect(jobTracing({}, undefined)).toEqual({})
    expect(jobTracing({ tracing: port }, span)).toEqual({ traceContext: { traceparent } })
    expect(jobTracing({ tracing: { ...port, inject: () => undefined } }, span)).toEqual({})
  })

  it("observes each handler of a set under its own route key and passes its arguments on", async () => {
    const { spans, port } = recording()
    const handlers = { get: async (_request: Request, params: { id: string }) => new Response(params.id) }
    expect(observeHttpHandlers({}, "holds", handlers)).toBe(handlers)
    const observed = observeHttpHandlers({ tracing: port }, "holds", handlers)
    expect(await (await observed.get(request(), { id: "h1" })).text()).toBe("h1")
    expect(spans[0]!.attributes["xonava.http.route"]).toBe("holds.get")
  })

  it("refuses a trustIncomingTrace that is neither a boolean nor a function", () => {
    const deps = { assertValidCsrf: () => undefined, resolveAbacBundle: async () => null }
    expect(() => assertFrameworkAdapterDeps({ ...deps, trustIncomingTrace: "yes" })).toThrow(/trustIncomingTrace/)
    expect(() => assertFrameworkAdapterDeps({ ...deps, trustIncomingTrace: true })).not.toThrow()
  })
})

describe("request metrics", () => {
  const recordingMetrics = () => {
    const records: [string, Record<string, string>][] = []
    return { records, metrics: { record: (metric: { name: string }, _value: number, labels: Record<string, string>) => { records.push([metric.name, { ...labels }]) } } }
  }

  it("records the duration by route key, method and status class, with or without tracing", async () => {
    const { records, metrics } = recordingMetrics()
    let handed: unknown = "unset"
    await observeHttpRequest({ metrics }, request(), "items.create", async (span) => { handed = span; return ok() })
    await expect(observeHttpRequest({ metrics, tracing: recording().port }, request({}, "PROPFIND"), "items.create", async () => { throw new Error("down") })).rejects.toThrow("down")
    expect(handed).toBeUndefined()
    expect(records).toEqual([
      ["xonava.http.request.duration", { "xonava.http.route": "items.create", "xonava.http.method": "POST", "xonava.http.status_class": "2xx" }],
      ["xonava.http.request.duration", { "xonava.http.route": "items.create", "xonava.http.method": "_OTHER", "xonava.http.status_class": "5xx" }],
    ])
    expect(JSON.stringify(records)).not.toContain("SECRET")
  })

  it("hands the metrics port to the operations and observes handler sets", async () => {
    const { records, metrics } = recordingMetrics()
    expect(operationTracing({ metrics }, undefined)).toEqual({ metrics })
    const observed = observeHttpHandlers({ metrics }, "holds", { list: async (_request: Request) => new Response("") })
    await observed.list(request())
    expect(records[0]![1]["xonava.http.route"]).toBe("holds.list")
  })
})
