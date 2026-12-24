import { FrameworkCoreError } from "../domain/errors"

/**
 * Distributed tracing port. Core has no tracing dependency: it describes the minimum it needs and an adapter (for example
 * `@xonava/adapters/opentelemetry`) implements it. Every method is best effort: core calls the port only through
 * `guardTracing`, which contains a throwing implementation, so tracing can never change an operation's result.
 *
 * Spans carry LOW-CARDINALITY attributes only (see `SPAN_ATTRIBUTES`). Identifiers, tenants, actors, inputs, idempotency keys, SQL
 * and raw error messages never reach a span.
 */

export type SpanKind = "internal" | "server" | "producer" | "consumer"
export type SpanAttributeValue = string | number | boolean
export type SpanStatus = "ok" | "error"

/** What a failed span records: the framework error code and the error's class name. Never the message. */
export interface SpanFailure {
  readonly code: string
  readonly className: string
}

/** A W3C trace context (`traceparent`, optional `tracestate`). Always format-validated before it is stored or trusted. */
export interface TraceContext {
  readonly traceparent: string
  readonly tracestate?: string
}

/** A mutable text carrier a context is injected into (an outbox record's metadata, a header map). */
export interface TraceContextCarrier {
  traceparent?: string
  tracestate?: string
}

export interface SpanHandle {
  setAttribute(key: string, value: SpanAttributeValue): void
  recordError(failure: SpanFailure): void
  /** Ends the span; further calls are ignored. */
  end(status: SpanStatus): void
}

export interface StartSpanOptions {
  readonly kind: SpanKind
  readonly attributes?: Readonly<Record<string, SpanAttributeValue>>
  /** A span started earlier in this process, or a context extracted from a carrier. Without one the implementation decides (typically its active context). */
  readonly parent?: SpanHandle | TraceContext
}

export interface TracingPort {
  startSpan(name: string, options: StartSpanOptions): SpanHandle
  /** Writes the context of `span` (or, without one, of the implementation's active context) into `carrier`. */
  inject(carrier: TraceContextCarrier, span?: SpanHandle): void
  /** Reads a context from a carrier; `undefined` when absent or malformed. Never throws. */
  extract(carrier: Readonly<TraceContextCarrier>): TraceContext | undefined
}

/** Span names, defined once. All are prefixed `xonava.` and none contains request data. */
export const SPAN_NAMES = Object.freeze({
  operation: "xonava.operation",
  transaction: "xonava.transaction",
  authorize: "xonava.authorize",
  outboxAppend: "xonava.outbox.append",
  outboxDeliver: "xonava.outbox.deliver",
  outboxPublish: "xonava.outbox.publish",
  inboxConsume: "xonava.inbox.consume",
  jobClaim: "xonava.job.claim",
  jobRun: "xonava.job.run",
  workflowClaim: "xonava.workflow.claim",
  workflowStep: "xonava.workflow.step",
  httpRequest: "xonava.http.request",
  scheduleRun: "xonava.schedule.run",
} as const)

/** Span attribute names, defined once. This is the complete allowlist: any other key is dropped by `guardTracing`. */
export const SPAN_ATTRIBUTES = Object.freeze({
  operationKey: "xonava.operation.key",
  operationKind: "xonava.operation.kind",
  outcome: "xonava.outcome",
  errorCode: "xonava.error.code",
  errorClass: "xonava.error.class",
  dialect: "xonava.db.dialect",
  jobType: "xonava.job.type",
  jobVersion: "xonava.job.version",
  workflowType: "xonava.workflow.type",
  workflowVersion: "xonava.workflow.version",
  outboxEventType: "xonava.outbox.event_type",
  httpMethod: "xonava.http.method",
  routeKey: "xonava.http.route",
  statusCode: "xonava.http.status_code",
} as const)

const ALLOWED_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(Object.values(SPAN_ATTRIBUTES))
export const MAX_SPAN_ATTRIBUTE_LENGTH = 128
const traceparentPattern = (): RegExp => /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/
const tracestateMemberPattern = (): RegExp => /^[a-z0-9][a-z0-9_\-*/]{0,255}(?:@[a-z][a-z0-9_\-*/]{0,13})?=[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/
const MAX_TRACESTATE_LENGTH = 512
const MAX_TRACESTATE_MEMBERS = 32

/** Whether `value` is a W3C `traceparent` (version 00, lower-case hex, non-zero trace and parent ids). */
export function isValidTraceparent(value: unknown): value is string {
  return typeof value === "string" && traceparentPattern().test(value)
}

/** The canonical `tracestate` (members trimmed, empty members dropped) or `undefined` when it is not a valid W3C list. */
function canonicalTracestate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_TRACESTATE_LENGTH) return undefined
  const members = value.split(",").map((member) => member.trim()).filter((member) => member.length > 0)
  if (members.length === 0 || members.length > MAX_TRACESTATE_MEMBERS) return undefined
  const keys = new Set<string>()
  for (const member of members) {
    if (!tracestateMemberPattern().test(member)) return undefined
    const key = member.slice(0, member.indexOf("="))
    if (keys.has(key)) return undefined
    keys.add(key)
  }
  return members.join(",")
}

/**
 * Reads a W3C trace context from a carrier. Anything that is not exactly the W3C format yields `undefined` (a malformed
 * `tracestate` alone is dropped, the valid `traceparent` is kept). Never throws and never trusts more than the format.
 */
export function parseTraceContext(carrier: unknown): TraceContext | undefined {
  try {
    const own = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(carrier, key)
      return descriptor && "value" in descriptor ? descriptor.value : undefined
    }
    const traceparent = own("traceparent")
    if (!isValidTraceparent(traceparent)) return undefined
    const tracestate = canonicalTracestate(own("tracestate"))
    return tracestate !== undefined ? Object.freeze({ traceparent, tracestate }) : Object.freeze({ traceparent })
  // Stryker disable next-line BlockStatement: a hostile carrier throws inside the try; the empty block returns undefined as well.
  } catch {
    return undefined
  }
}

/** The framework error code and class name of a failure: the only error details a span ever records. */
export function describeSpanFailure(error: unknown): SpanFailure {
  const rawCode = error instanceof FrameworkCoreError ? error.code : undefined
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : "UNKNOWN"
  let name: unknown
  // Stryker disable next-line BlockStatement: an unreadable constructor leaves `name` undefined either way.
  try { name = error instanceof Error ? error.constructor.name : undefined } catch { name = undefined }
  const className = typeof name === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : "Error"
  return { code, className }
}

function sanitizeAttribute(key: string, value: unknown): SpanAttributeValue | undefined {
  if (!ALLOWED_ATTRIBUTE_KEYS.has(key)) return undefined
  if (typeof value === "string") {
    const bounded = value.slice(0, MAX_SPAN_ATTRIBUTE_LENGTH)
    if (key === SPAN_ATTRIBUTES.outcome && bounded !== "ok" && bounded !== "error") return undefined
    return bounded
  }
  if (key === SPAN_ATTRIBUTES.outcome) return undefined
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "boolean") return value
  return undefined
}

function sanitizeAttributes(attributes: Readonly<Record<string, unknown>> | undefined): Record<string, SpanAttributeValue> {
  const output: Record<string, SpanAttributeValue> = Object.create(null) as Record<string, SpanAttributeValue>
  if (!attributes) return output
  for (const key of Object.keys(attributes)) {
    const value = sanitizeAttribute(key, attributes[key])
    if (value !== undefined) output[key] = value
  }
  return output
}

const NOOP_SPAN: SpanHandle = Object.freeze({ setAttribute() {}, recordError() {}, end() {} })

/** A tracing port that records nothing. The default when none is configured. */
const NOOP_TRACING: TracingPort = Object.freeze({ startSpan: () => NOOP_SPAN, inject() {}, extract: () => undefined })
export function createNoopTracing(): TracingPort {
  return NOOP_TRACING
}

const rawHandles = new WeakMap<object, SpanHandle>()
const guardedPorts = new WeakMap<object, TracingPort>()

function unwrapParent(parent: SpanHandle | TraceContext | undefined): SpanHandle | TraceContext | undefined {
  if (parent === undefined) return undefined
  if ("traceparent" in parent) return parseTraceContext(parent)
  return rawHandles.get(parent)
}

/**
 * A port is synchronous and is never awaited. One that is written as async anyway must not leave a rejection unhandled, which
 * would end the process. Returns whether `result` was a promise.
 */
export function absorbRejection(result: unknown): boolean {
  if (typeof (result as { then?: unknown } | null | undefined)?.then !== "function") return false
  void (result as PromiseLike<unknown>).then(undefined, () => undefined)
  return true
}

function guardHandle(raw: SpanHandle): SpanHandle {
  let ended = false
  const guarded: SpanHandle = Object.freeze({
    setAttribute(key: string, value: SpanAttributeValue): void {
      if (ended) return
      const safe = sanitizeAttribute(String(key), value)
      if (safe === undefined) return
      try { absorbRejection(raw.setAttribute(key, safe)) } catch { /* tracing is observational */ }
    },
    recordError(failure: SpanFailure): void {
      if (ended) return
      try { absorbRejection(raw.recordError({ code: sanitizeFailureText(failure.code, "UNKNOWN"), className: sanitizeFailureText(failure.className, "Error") })) } catch { /* tracing is observational */ }
    },
    end(status: SpanStatus): void {
      if (ended) return
      ended = true
      try { absorbRejection(raw.end(status)) } catch { /* tracing is observational */ }
    },
  })
  rawHandles.set(guarded, raw)
  return guarded
}

function sanitizeFailureText(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(value) ? value : fallback
}

/**
 * Wraps a port so it can never throw, never receives an attribute outside `SPAN_ATTRIBUTES`, never receives a malformed trace
 * context, and never hands back one. The wrapper is memoised per port. `undefined` (and the no-op port) is returned unwrapped.
 */
export function guardTracing(port: TracingPort | undefined): TracingPort {
  if (port === undefined || port === NOOP_TRACING) return NOOP_TRACING
  const existing = guardedPorts.get(port)
  if (existing) return existing
  const guarded: TracingPort = Object.freeze({
    startSpan(name: string, options: StartSpanOptions): SpanHandle {
      try {
        const parent = unwrapParent(options.parent)
        const raw = port.startSpan(name, { kind: options.kind, attributes: sanitizeAttributes(options.attributes), ...(parent !== undefined ? { parent } : {}) })
        return absorbRejection(raw) ? NOOP_SPAN : guardHandle(raw)
      } catch {
        return NOOP_SPAN
      }
    },
    inject(carrier: TraceContextCarrier, span?: SpanHandle): void {
      try {
        const scratch: TraceContextCarrier = {}
        absorbRejection(port.inject(scratch, span === undefined ? undefined : rawHandles.get(span)))
        // Only a valid context is copied; `Object.assign` ignores `undefined`.
        Object.assign(carrier, parseTraceContext(scratch))
      // Stryker disable next-line BlockStatement: tracing is observational; a failed inject leaves the carrier untouched either way.
      } catch { /* tracing is observational */ }
    },
    extract(carrier: Readonly<TraceContextCarrier>): TraceContext | undefined {
      try {
        const context = parseTraceContext(carrier)
        if (!context) return undefined
        const extracted = port.extract(context)
        return absorbRejection(extracted) ? undefined : parseTraceContext(extracted)
      // Stryker disable next-line BlockStatement: a throwing port yields undefined; the empty block does as well.
      } catch {
        return undefined
      }
    },
  })
  guardedPorts.set(port, guarded)
  return guarded
}

export function startSpan(tracing: TracingPort | undefined, name: string, options: StartSpanOptions): SpanHandle {
  return guardTracing(tracing).startSpan(name, options)
}

/** Ends a span successfully (`xonava.outcome` = `ok`). */
export function endSpanOk(span: SpanHandle): void {
  span.setAttribute(SPAN_ATTRIBUTES.outcome, "ok")
  span.end("ok")
}

/** Ends a span as failed: records the framework error code and class name, never the message. */
export function endSpanError(span: SpanHandle, error: unknown): void {
  const failure = describeSpanFailure(error)
  endSpanFailed(span, failure)
}

/** Ends a span as failed with an explicit low-cardinality code (a job or workflow outcome that is not an exception). */
export function endSpanFailed(span: SpanHandle, failure: SpanFailure): void {
  span.setAttribute(SPAN_ATTRIBUTES.outcome, "error")
  span.setAttribute(SPAN_ATTRIBUTES.errorCode, failure.code)
  span.setAttribute(SPAN_ATTRIBUTES.errorClass, failure.className)
  span.recordError(failure)
  span.end("error")
}

/** Runs `work` inside a span, ending it ok or failed, and rethrows the work's own error untouched. */
export async function runInSpan<T>(tracing: TracingPort | undefined, name: string, options: StartSpanOptions, work: (span: SpanHandle) => Promise<T>): Promise<T> {
  const span = startSpan(tracing, name, options)
  try {
    const result = await work(span)
    endSpanOk(span)
    return result
  } catch (error) {
    endSpanError(span, error)
    throw error
  }
}

/** Injects the context of `span` into a fresh carrier and returns it validated; `undefined` when nothing valid was written. */
export function injectTraceContext(tracing: TracingPort | undefined, span: SpanHandle | undefined): TraceContext | undefined {
  const carrier: TraceContextCarrier = {}
  guardTracing(tracing).inject(carrier, span)
  return parseTraceContext(carrier)
}

/** The longest stored trace context that is read back: both W3C fields at their bounds, fully escaped. */
export const MAX_STORED_TRACE_CONTEXT_LENGTH = 1200

const authorityContexts = new WeakMap<object, TraceContext>()

/**
 * Remembers the trace of the operation that captured a deferred-work authority, in this process only: the context is never part
 * of the authority itself, so it is neither stored in it nor compared.
 */
export function bindAuthorityTraceContext(authority: object, context: TraceContext | undefined): void {
  if (context !== undefined) authorityContexts.set(authority, context)
}

/**
 * The column value a store writes for a new job or workflow instance: the explicit context, or the one of the operation that
 * captured `authority`. `null` when there is none or it is not a valid W3C context.
 */
export function encodeStoredTraceContext(explicit: TraceContext | undefined, authority?: object): string | null {
  const context = parseTraceContext(explicit ?? (authority === undefined ? undefined : authorityContexts.get(authority)))
  return context === undefined ? null : JSON.stringify(context)
}

/** Reads a stored column: anything that is absent, over-long or not a valid W3C context is `undefined`. Never throws. */
export function decodeStoredTraceContext(value: unknown): TraceContext | undefined {
  if (typeof value !== "string" || value.length > MAX_STORED_TRACE_CONTEXT_LENGTH) return undefined
  try {
    return parseTraceContext(JSON.parse(value))
  } catch {
    return undefined
  }
}
