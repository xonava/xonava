import {
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  TraceFlags,
  context,
  createTraceState,
  defaultTextMapGetter,
  defaultTextMapSetter,
  isSpanContextValid,
  trace,
  type Context,
  type Span,
  type TextMapPropagator,
  type Tracer,
} from "@opentelemetry/api"
import { parseTraceContext, type SpanHandle, type SpanKind, type StartSpanOptions, type TraceContext, type TraceContextCarrier, type TracingPort } from "@xonava/core/telemetry"

const KINDS: Readonly<Record<SpanKind, OtelSpanKind>> = { internal: OtelSpanKind.INTERNAL, server: OtelSpanKind.SERVER, producer: OtelSpanKind.PRODUCER, consumer: OtelSpanKind.CONSUMER }

/**
 * A minimal W3C Trace Context propagator over `@opentelemetry/api` primitives, so the bridge works without registering a global
 * propagator and without `@opentelemetry/core`. It reads and writes only `traceparent` (version 00) and `tracestate`; a
 * malformed carrier is ignored.
 */
export function createW3CTraceContextPropagator(): TextMapPropagator {
  return {
    inject(ctx, carrier, setter) {
      const spanContext = trace.getSpanContext(ctx)
      if (!spanContext || !isSpanContextValid(spanContext)) return
      const flags = (spanContext.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? "01" : "00"
      setter.set(carrier, "traceparent", `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`)
      const state = spanContext.traceState?.serialize()
      if (state) setter.set(carrier, "tracestate", state)
    },
    extract(ctx, carrier, getter) {
      const read = (key: string): string | undefined => {
        const value = getter.get(carrier, key)
        return Array.isArray(value) ? value[0] : value
      }
      const parsed = parseTraceContext({ traceparent: read("traceparent"), tracestate: read("tracestate") })
      if (!parsed) return ctx
      const [, traceId, spanId, flags] = parsed.traceparent.split("-") as [string, string, string, string]
      return trace.setSpanContext(ctx, {
        traceId,
        spanId,
        traceFlags: parseInt(flags, 16) & TraceFlags.SAMPLED,
        isRemote: true,
        ...(parsed.tracestate !== undefined ? { traceState: createTraceState(parsed.tracestate) } : {}),
      })
    },
    fields: () => ["traceparent", "tracestate"],
  }
}

/**
 * Implements the framework's `TracingPort` on top of `@opentelemetry/api`.
 *
 * - Spans are started on `tracer`. A span without an explicit parent continues the active OpenTelemetry context (for example an
 *   HTTP server span), so framework spans nest under whatever the application already traces.
 * - `inject` writes the span's W3C context (`traceparent`, `tracestate`) and `extract` validates one; a malformed carrier yields
 *   `undefined`. A remote parent is resolved with `propagator` (default: a built-in W3C Trace Context propagator).
 * - Success leaves the span status unset, as OpenTelemetry instrumentation guidance asks; a failure sets status ERROR whose
 *   message is the framework error code, and records an exception event carrying the class name and that code. Raw error
 *   messages never reach OpenTelemetry.
 *
 * The framework only ever supplies low-cardinality `xonava.*` attributes (documented in `docs/spec/telemetry.md`).
 */
export function createOpenTelemetryTracing(tracer: Tracer, propagator: TextMapPropagator = createW3CTraceContextPropagator()): TracingPort {
  const spans = new WeakMap<object, Span>()

  const parentContext = (parent: StartSpanOptions["parent"]): Context => {
    const active = context.active()
    if (parent === undefined) return active
    if ("traceparent" in parent) return propagator.extract(active, { ...parent }, defaultTextMapGetter)
    const span = spans.get(parent)
    return span ? trace.setSpan(active, span) : active
  }

  return {
    startSpan(name, options): SpanHandle {
      const span = tracer.startSpan(name, { kind: KINDS[options.kind], ...(options.attributes !== undefined ? { attributes: { ...options.attributes } } : {}) }, parentContext(options.parent))
      let errorCode: string | undefined
      const handle: SpanHandle = {
        setAttribute: (key, value) => { span.setAttribute(key, value) },
        recordError: (failure) => {
          errorCode = failure.code
          span.recordException({ name: failure.className, message: failure.code })
        },
        end: (status) => {
          if (status === "error") span.setStatus({ code: SpanStatusCode.ERROR, ...(errorCode !== undefined ? { message: errorCode } : {}) })
          span.end()
        },
      }
      spans.set(handle, span)
      return handle
    },
    inject(carrier: TraceContextCarrier, handle?: SpanHandle): void {
      const span = handle ? spans.get(handle) : undefined
      const ctx = span ? trace.setSpan(context.active(), span) : context.active()
      propagator.inject(ctx, carrier, defaultTextMapSetter)
    },
    extract(carrier: Readonly<TraceContextCarrier>): TraceContext | undefined {
      return parseTraceContext(carrier)
    },
  }
}
