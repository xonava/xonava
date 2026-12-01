import type { SpanAttributeValue, SpanFailure, SpanHandle, SpanKind, SpanStatus, StartSpanOptions, TraceContext, TraceContextCarrier, TracingPort } from "../tracing"

export interface RecordedSpan {
  readonly name: string
  readonly kind: SpanKind
  readonly traceId: string
  readonly spanId: string
  /** The span id of the parent (local span or remote context), if any. */
  readonly parentSpanId?: string
  readonly attributes: Record<string, SpanAttributeValue>
  readonly errors: SpanFailure[]
  status?: SpanStatus
  ended: boolean
}

/** A recording fake TracingPort that keeps every span, generates W3C-shaped ids and propagates context through carriers. */
export function createRecordingTracing(): TracingPort & { readonly spans: RecordedSpan[]; byName(name: string): RecordedSpan[] } {
  const spans: RecordedSpan[] = []
  const handles = new WeakMap<object, RecordedSpan>()
  let counter = 0
  const hex = (n: number, width: number): string => n.toString(16).padStart(width, "0")
  return {
    spans,
    byName: (name) => spans.filter((span) => span.name === name),
    startSpan(name: string, options: StartSpanOptions): SpanHandle {
      counter += 1
      let traceId = hex(counter * 7919, 32)
      let parentSpanId: string | undefined
      const parent = options.parent
      if (parent !== undefined) {
        if ("traceparent" in parent) {
          const [, remoteTrace, remoteSpan] = parent.traceparent.split("-")
          traceId = remoteTrace!
          parentSpanId = remoteSpan!
        } else {
          const local = handles.get(parent)
          if (local) { traceId = local.traceId; parentSpanId = local.spanId }
        }
      }
      const span: RecordedSpan = { name, kind: options.kind, traceId, spanId: hex(counter, 16), ...(parentSpanId !== undefined ? { parentSpanId } : {}), attributes: { ...options.attributes }, errors: [], ended: false }
      spans.push(span)
      const handle: SpanHandle = {
        setAttribute: (key, value) => { span.attributes[key] = value },
        recordError: (failure) => { span.errors.push(failure) },
        end: (status) => { span.status = status; span.ended = true },
      }
      handles.set(handle, span)
      return handle
    },
    inject(carrier: TraceContextCarrier, handle?: SpanHandle): void {
      const span = handle ? handles.get(handle) : undefined
      if (span) carrier.traceparent = `00-${span.traceId}-${span.spanId}-01`
    },
    extract(carrier: Readonly<TraceContextCarrier>): TraceContext | undefined {
      return carrier.traceparent === undefined ? undefined : { traceparent: carrier.traceparent, ...(carrier.tracestate !== undefined ? { tracestate: carrier.tracestate } : {}) }
    },
  }
}
