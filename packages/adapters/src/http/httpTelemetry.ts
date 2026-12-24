import { METRIC_LABELS, METRIC_NAMES, SPAN_ATTRIBUTES, SPAN_NAMES, recordMetric, startTimer, endSpanError, endSpanFailed, endSpanOk, guardTracing, injectTraceContext, type MetricsPort, type SpanHandle, type TraceContext, type TracingPort } from "@xonava/core/telemetry"
import type { FrameworkAdapterDeps } from "../server/frameworkAdapterDeps"

/** What a framework HTTP handler needs to be observed; every member of it is optional. */
export type HttpObservability = Pick<FrameworkAdapterDeps, "tracing" | "trustIncomingTrace" | "metrics">

/** The methods a span records; any other method is recorded as `_OTHER`, so a caller cannot add values. */
const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

/** The caller's trace context, only when the application says it trusts this caller. A throwing or async predicate is a no. */
function trustedParent(options: HttpObservability, tracing: TracingPort, request: Request): TraceContext | undefined {
  try {
    const trust = options.trustIncomingTrace
    if (trust !== true && !(typeof trust === "function" && trust(request) === true)) return undefined
    const traceparent = request.headers.get("traceparent")
    const tracestate = request.headers.get("tracestate")
    return traceparent === null ? undefined : tracing.extract({ traceparent, ...(tracestate === null ? {} : { tracestate }) })
  } catch {
    return undefined
  }
}

/**
 * Observes one framework HTTP handler: its duration per route key, method and status class, and a `xonava.http.request` span
 * handed to it, so the operations it runs are its children. Records the method, the route key and the status: never the URL,
 * query, headers or ids. Without a metrics or tracing port it only calls `run`.
 */
export async function observeHttpRequest(options: HttpObservability, request: Request, routeKey: string, run: (traceParent?: SpanHandle) => Promise<Response>): Promise<Response> {
  if (options.tracing === undefined && options.metrics === undefined) return run()
  const method = METHODS.has(request.method) ? request.method : "_OTHER"
  const elapsed = startTimer()
  const measure = (status: number) => recordMetric(options.metrics, METRIC_NAMES.httpRequestDuration, elapsed(), { [METRIC_LABELS.routeKey]: routeKey, [METRIC_LABELS.httpMethod]: method, [METRIC_LABELS.statusClass]: `${Math.floor(status / 100)}xx` })
  const span = options.tracing === undefined ? undefined : startRequestSpan(options, options.tracing, request, method, routeKey)
  try {
    const response = await run(span)
    measure(response.status)
    if (span !== undefined) {
      span.setAttribute(SPAN_ATTRIBUTES.statusCode, response.status)
      if (response.status >= 500) endSpanFailed(span, { code: "HTTP_SERVER_ERROR", className: "HttpStatus" })
      else endSpanOk(span)
    }
    return response
  } catch (error) {
    measure(500)
    if (span !== undefined) endSpanError(span, error)
    throw error
  }
}

function startRequestSpan(options: HttpObservability, port: TracingPort, request: Request, method: string, routeKey: string): SpanHandle {
  const tracing = guardTracing(port)
  const parent = trustedParent(options, tracing, request)
  return tracing.startSpan(SPAN_NAMES.httpRequest, {
    kind: "server",
    ...(parent === undefined ? {} : { parent }),
    attributes: { [SPAN_ATTRIBUTES.httpMethod]: method, [SPAN_ATTRIBUTES.routeKey]: routeKey },
  })
}

/** The `createOperationContext` fields that observe a handler's operations and make them children of its request span. */
export function operationTracing(options: HttpObservability, traceParent: SpanHandle | undefined): { tracing?: TracingPort; metrics?: MetricsPort; traceParent?: SpanHandle } {
  return { ...(options.tracing === undefined ? {} : { tracing: options.tracing }), ...(options.metrics === undefined ? {} : { metrics: options.metrics }), ...(traceParent === undefined ? {} : { traceParent }) }
}

/** The `NewJob` field of a job a handler enqueues itself, so its run continues the request's trace. */
export function jobTracing(options: HttpObservability, span: SpanHandle | undefined): { traceContext?: TraceContext } {
  const context = span === undefined ? undefined : injectTraceContext(options.tracing, span)
  return context === undefined ? {} : { traceContext: context }
}

/** Observes every handler of a ready-made handler set under the route key `<prefix>.<name>`. */
export function observeHttpHandlers<T extends object>(options: HttpObservability, prefix: string, handlers: T): T {
  if (options.tracing === undefined && options.metrics === undefined) return handlers
  return Object.freeze(Object.fromEntries(Object.entries(handlers as Record<string, (request: Request, ...rest: never[]) => Promise<Response>>).map(([name, handler]) =>
    [name, (request: Request, ...rest: never[]) => observeHttpRequest(options, request, `${prefix}.${name}`, () => handler(request, ...rest))]))) as T
}
