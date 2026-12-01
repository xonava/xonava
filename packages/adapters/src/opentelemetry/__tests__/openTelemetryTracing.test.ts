import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, trace, type Context, type ContextManager, type TextMapPropagator } from "@opentelemetry/api"
import { AlwaysOffSampler, BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { guardTracing, type TracingPort } from "@xonava/core/telemetry"
import { createOpenTelemetryTracing, createW3CTraceContextPropagator } from "../index"

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"

/** A minimal synchronous context manager so `context.with` works without `@opentelemetry/context-async-hooks`. */
class StackContextManager implements ContextManager {
  private current: Context = ROOT_CONTEXT
  active(): Context { return this.current }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(ctx: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
    const previous = this.current
    this.current = ctx
    try { return fn.call(thisArg, ...args) } finally { this.current = previous }
  }
  bind<T>(_ctx: Context, target: T): T { return target }
  enable(): this { return this }
  disable(): this { this.current = ROOT_CONTEXT; return this }
}

const exporter = new InMemorySpanExporter()
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
const tracer = provider.getTracer("test")

beforeAll(() => { context.setGlobalContextManager(new StackContextManager()) })
afterAll(() => { context.disable() })
beforeEach(() => { exporter.reset() })

const finished = () => exporter.getFinishedSpans()

describe("createOpenTelemetryTracing", () => {
  it("maps kind, name and attributes", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    tracing.startSpan("xonava.a", { kind: "internal", attributes: { "xonava.operation.key": "orders.place", "xonava.job.version": 2 } }).end("ok")
    tracing.startSpan("xonava.b", { kind: "producer" }).end("ok")
    tracing.startSpan("xonava.c", { kind: "consumer" }).end("ok")
    const [a, b, c] = finished()
    expect(a).toMatchObject({ name: "xonava.a", kind: SpanKind.INTERNAL, attributes: { "xonava.operation.key": "orders.place", "xonava.job.version": 2 } })
    expect(b!.kind).toBe(SpanKind.PRODUCER)
    expect(c!.kind).toBe(SpanKind.CONSUMER)
  })

  it("sets attributes after start and leaves a successful span's status unset", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const span = tracing.startSpan("x", { kind: "internal" })
    span.setAttribute("xonava.outcome", "ok")
    span.end("ok")
    expect(finished()[0]).toMatchObject({ attributes: { "xonava.outcome": "ok" }, status: { code: SpanStatusCode.UNSET } })
  })

  it("marks a failure as ERROR with the code as message and records the class and code, never a message", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const span = tracing.startSpan("x", { kind: "internal" })
    span.recordError({ code: "VALIDATION_ERROR", className: "ValidationError" })
    span.end("error")
    const [recorded] = finished()
    expect(recorded!.status).toEqual({ code: SpanStatusCode.ERROR, message: "VALIDATION_ERROR" })
    expect(recorded!.events).toHaveLength(1)
    expect(recorded!.events[0]).toMatchObject({ name: "exception", attributes: { "exception.type": "ValidationError", "exception.message": "VALIDATION_ERROR" } })
  })

  it("marks an error span without a recorded failure as ERROR without a message", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    tracing.startSpan("x", { kind: "internal" }).end("error")
    expect(finished()[0]!.status).toEqual({ code: SpanStatusCode.ERROR })
  })

  it("nests a child under a parent handle in the same trace", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const parent = tracing.startSpan("parent", { kind: "internal" })
    const child = tracing.startSpan("child", { kind: "internal", parent })
    child.end("ok")
    parent.end("ok")
    const [c, p] = finished()
    expect(c!.spanContext().traceId).toBe(p!.spanContext().traceId)
    expect(c!.parentSpanContext?.spanId).toBe(p!.spanContext().spanId)
    expect(p!.parentSpanContext).toBeUndefined()
  })

  it("continues the active OpenTelemetry context when no parent is given, and ignores a foreign handle", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const http = tracer.startSpan("http")
    context.with(trace.setSpan(context.active(), http), () => {
      tracing.startSpan("op", { kind: "internal" }).end("ok")
      tracing.startSpan("op2", { kind: "internal", parent: { setAttribute() {}, recordError() {}, end() {} } }).end("ok")
    })
    http.end()
    const spans = finished()
    for (const name of ["op", "op2"]) expect(spans.find((s) => s.name === name)!.parentSpanContext?.spanId).toBe(http.spanContext().spanId)
  })

  it("starts a root span when nothing is active", () => {
    createOpenTelemetryTracing(tracer).startSpan("root", { kind: "internal" }).end("ok")
    expect(finished()[0]!.parentSpanContext).toBeUndefined()
  })

  it("starts a span as a child of a remote trace context, keeping tracestate", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    tracing.startSpan("consume", { kind: "consumer", parent: { traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: "vendor=1" } }).end("ok")
    const [span] = finished()
    expect(span!.spanContext().traceId).toBe(TRACE)
    expect(span!.parentSpanContext).toMatchObject({ spanId: SPAN, isRemote: true })
    expect(span!.spanContext().traceState?.serialize()).toBe("vendor=1")
  })

  it("injects the span's W3C context, and the injected context round-trips to a child", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const producer = tracing.startSpan("append", { kind: "producer" })
    const carrier: { traceparent?: string; tracestate?: string } = {}
    tracing.inject(carrier, producer)
    producer.end("ok")
    const produced = finished()[0]!.spanContext()
    expect(carrier.traceparent).toBe(`00-${produced.traceId}-${produced.spanId}-01`)
    expect(carrier.tracestate).toBeUndefined()
    const parent = tracing.extract(carrier)!
    expect(parent).toEqual({ traceparent: carrier.traceparent })
    tracing.startSpan("deliver", { kind: "consumer", parent }).end("ok")
    expect(finished()[1]!.spanContext().traceId).toBe(produced.traceId)
    expect(finished()[1]!.parentSpanContext?.spanId).toBe(produced.spanId)
  })

  it("injects the active context without a span, and nothing when there is none", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    const empty: { traceparent?: string } = {}
    tracing.inject(empty)
    expect(empty).toEqual({})
    const active = tracer.startSpan("http")
    const carrier: { traceparent?: string } = {}
    context.with(trace.setSpan(context.active(), active), () => tracing.inject(carrier))
    expect(carrier.traceparent).toBe(`00-${active.spanContext().traceId}-${active.spanContext().spanId}-01`)
    active.end()
  })

  it("injects the remote tracestate and an unsampled flag", () => {
    const off = new BasicTracerProvider({ sampler: new AlwaysOffSampler() }).getTracer("off")
    const tracing = createOpenTelemetryTracing(off)
    const span = tracing.startSpan("x", { kind: "producer", parent: { traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: "a=1,b=2" } })
    const carrier: { traceparent?: string; tracestate?: string } = {}
    tracing.inject(carrier, span)
    expect(carrier.traceparent).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-00$`))
    expect(carrier.tracestate).toBe("a=1,b=2")
  })

  it("extract validates: malformed values are ignored, never thrown", () => {
    const tracing = createOpenTelemetryTracing(tracer)
    for (const bad of [{}, { traceparent: "nope" }, { traceparent: `00-${"0".repeat(32)}-${SPAN}-01` }, { traceparent: `ff-${TRACE}-${SPAN}-01` }, { traceparent: `00-${TRACE.toUpperCase()}-${SPAN}-01` }]) {
      expect(tracing.extract(bad)).toBeUndefined()
    }
    expect(tracing.extract({ traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: "!!bad" })).toEqual({ traceparent: `00-${TRACE}-${SPAN}-01` })
  })

  it("uses a supplied propagator for remote parents and injection", () => {
    const calls: string[] = []
    const custom: TextMapPropagator = {
      inject: (_ctx, carrier) => { calls.push("inject"); (carrier as Record<string, string>).traceparent = `00-${TRACE}-${SPAN}-01` },
      extract: (ctx) => { calls.push("extract"); return ctx },
      fields: () => ["traceparent"],
    }
    const tracing = createOpenTelemetryTracing(tracer, custom)
    tracing.startSpan("x", { kind: "consumer", parent: { traceparent: `00-${TRACE}-${SPAN}-01` } }).end("ok")
    const carrier: { traceparent?: string } = {}
    tracing.inject(carrier)
    expect(calls).toEqual(["extract", "inject"])
    expect(carrier.traceparent).toBe(`00-${TRACE}-${SPAN}-01`)
  })
})

describe("W3C propagator", () => {
  it("ignores malformed carriers and lists its fields", () => {
    const propagator = createW3CTraceContextPropagator()
    const getter = { get: (c: Record<string, string>, k: string) => c[k], keys: (c: Record<string, string>) => Object.keys(c) }
    expect(trace.getSpanContext(propagator.extract(ROOT_CONTEXT, { traceparent: "garbage" }, getter))).toBeUndefined()
    expect(trace.getSpanContext(propagator.extract(ROOT_CONTEXT, {}, getter))).toBeUndefined()
    expect(trace.getSpanContext(propagator.extract(ROOT_CONTEXT, { traceparent: `00-${TRACE}-${SPAN}-01` }, getter))?.traceId).toBe(TRACE)
    expect(propagator.fields()).toEqual(["traceparent", "tracestate"])
  })

  it("reads the first value of a multi-value header", () => {
    const propagator = createW3CTraceContextPropagator()
    const getter = { get: () => [`00-${TRACE}-${SPAN}-01`, "x"], keys: () => [] as string[] }
    expect(trace.getSpanContext(propagator.extract(ROOT_CONTEXT, {}, getter))?.spanId).toBe(SPAN)
  })
})

describe("failures stay contained behind the core guard", () => {
  it("a tracer that throws never reaches the caller", () => {
    const throwingTracer = { startSpan: () => { throw new Error("sdk down") }, startActiveSpan: () => { throw new Error("sdk down") } }
    const tracing: TracingPort = guardTracing(createOpenTelemetryTracing(throwingTracer as never))
    const span = tracing.startSpan("x", { kind: "internal", attributes: { "xonava.operation.key": "k" } })
    expect(() => { span.setAttribute("xonava.outcome", "ok"); span.end("ok") }).not.toThrow()
    expect(() => tracing.inject({}, span)).not.toThrow()
  })

  it("drops non-allowlisted attributes before they reach OpenTelemetry", () => {
    const tracing = guardTracing(createOpenTelemetryTracing(tracer))
    const span = tracing.startSpan("x", { kind: "internal", attributes: { "xonava.operation.key": "k", tenantId: "tenant-SECRET" } })
    span.setAttribute("userId", "user-SECRET")
    span.end("ok")
    expect(JSON.stringify(finished()[0]!.attributes)).not.toContain("SECRET")
  })
})
