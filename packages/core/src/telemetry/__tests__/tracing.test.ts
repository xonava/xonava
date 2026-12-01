import { describe, expect, it } from "vitest"
import { ConflictError, ValidationError } from "../../domain/errors"
import { MAX_SPAN_ATTRIBUTE_LENGTH, SPAN_ATTRIBUTES, SPAN_NAMES, createNoopTracing, describeSpanFailure, endSpanError, endSpanFailed, endSpanOk, guardTracing, injectTraceContext, isValidTraceparent, parseTraceContext, runInSpan, startSpan, type SpanHandle, type TracingPort } from "../tracing"
import { createRecordingTracing } from "./recordingTracing"

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"
const VALID = `00-${TRACE}-${SPAN}-01`

describe("W3C trace context validation", () => {
  it("accepts exactly the version 00 format", () => {
    expect(isValidTraceparent(VALID)).toBe(true)
    expect(isValidTraceparent(`00-${TRACE}-${SPAN}-00`)).toBe(true)
  })

  it.each([
    ["wrong version", `01-${TRACE}-${SPAN}-01`],
    ["forbidden version ff", `ff-${TRACE}-${SPAN}-01`],
    ["upper-case hex", `00-${TRACE.toUpperCase()}-${SPAN}-01`],
    ["zero trace id", `00-${"0".repeat(32)}-${SPAN}-01`],
    ["zero parent id", `00-${TRACE}-${"0".repeat(16)}-01`],
    ["short trace id", `00-${TRACE.slice(1)}-${SPAN}-01`],
    ["long", `${VALID}-extra`],
    ["leading space", ` ${VALID}`],
    ["trailing newline", `${VALID}\n`],
    ["non-hex flags", `00-${TRACE}-${SPAN}-zz`],
    ["empty", ""],
  ])("rejects %s", (_name, value) => {
    expect(isValidTraceparent(value)).toBe(false)
    expect(parseTraceContext({ traceparent: value })).toBeUndefined()
  })

  it("never throws on hostile carriers and never trusts inherited or accessor properties", () => {
    expect(parseTraceContext(null)).toBeUndefined()
    expect(parseTraceContext("traceparent")).toBeUndefined()
    expect(parseTraceContext({ traceparent: 5 })).toBeUndefined()
    expect(parseTraceContext(Object.create({ traceparent: VALID }))).toBeUndefined()
    expect(parseTraceContext({ get traceparent(): string { throw new Error("boom") } })).toBeUndefined()
    expect(parseTraceContext(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("boom") } }))).toBeUndefined()
  })

  it("keeps a valid traceparent and drops only a malformed tracestate", () => {
    expect(parseTraceContext({ traceparent: VALID, tracestate: "vendor=value,other@tenant=x" })).toEqual({ traceparent: VALID, tracestate: "vendor=value,other@tenant=x" })
    for (const bad of ["", "no-equals", "UPPER=x", "a=b,a=c", `a=${"x".repeat(600)}`, Array.from({ length: 33 }, (_, i) => `k${i}=v`).join(","), "a=b\u0000"]) {
      expect(parseTraceContext({ traceparent: VALID, tracestate: bad })).toEqual({ traceparent: VALID })
    }
    expect(parseTraceContext({ traceparent: VALID, tracestate: 7 })).toEqual({ traceparent: VALID })
    // Optional whitespace and empty members are tolerated by the W3C grammar and canonicalised away.
    expect(parseTraceContext({ traceparent: VALID, tracestate: " a=b ,, c=d," })).toEqual({ traceparent: VALID, tracestate: "a=b,c=d" })
  })

  it("returns a frozen context", () => {
    expect(Object.isFrozen(parseTraceContext({ traceparent: VALID }))).toBe(true)
  })
})

describe("span failure description", () => {
  it("records only the framework error code and the class name", () => {
    expect(describeSpanFailure(new ValidationError("secret tenant-123 message"))).toEqual({ code: "VALIDATION_ERROR", className: "ValidationError" })
    expect(describeSpanFailure(new ConflictError())).toEqual({ code: "CONFLICT", className: "ConflictError" })
    expect(describeSpanFailure(new TypeError("raw message"))).toEqual({ code: "UNKNOWN", className: "TypeError" })
    expect(describeSpanFailure("a thrown string")).toEqual({ code: "UNKNOWN", className: "Error" })
    expect(describeSpanFailure(undefined)).toEqual({ code: "UNKNOWN", className: "Error" })
  })

  it("falls back for a class name that is not an identifier and for a throwing constructor", () => {
    class Odd extends Error {}
    Object.defineProperty(Odd, "name", { value: "has space and 123-id" })
    expect(describeSpanFailure(new Odd("x")).className).toBe("Error")
    const hostile = new Error("x")
    Object.defineProperty(hostile, "constructor", { get() { throw new Error("boom") } })
    expect(describeSpanFailure(hostile)).toEqual({ code: "UNKNOWN", className: "Error" })
  })
})

describe("attribute allowlist", () => {
  it("defines every name once, prefixed xonava.", () => {
    for (const name of [...Object.values(SPAN_ATTRIBUTES), ...Object.values(SPAN_NAMES)]) expect(name).toMatch(/^xonava\.[a-z_.]+$/)
    expect(new Set(Object.values(SPAN_ATTRIBUTES)).size).toBe(Object.keys(SPAN_ATTRIBUTES).length)
    expect(new Set(Object.values(SPAN_NAMES)).size).toBe(Object.keys(SPAN_NAMES).length)
  })

  it("drops attributes outside the allowlist at start and on setAttribute", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "xonava.test", { kind: "internal", attributes: { [SPAN_ATTRIBUTES.operationKey]: "orders.create", tenantId: "t-1", "xonava.tenant.id": "t-1", userId: "u-1" } })
    span.setAttribute("actorId", "u-1")
    span.setAttribute("xonava.request.input", "{}")
    span.setAttribute(SPAN_ATTRIBUTES.dialect, "pg")
    expect(recording.spans[0]!.attributes).toEqual({ [SPAN_ATTRIBUTES.operationKey]: "orders.create", [SPAN_ATTRIBUTES.dialect]: "pg" })
  })

  it("drops non-primitive and non-finite values, bounds strings and restricts the outcome", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "xonava.test", { kind: "internal", attributes: { [SPAN_ATTRIBUTES.jobVersion]: Number.NaN, [SPAN_ATTRIBUTES.jobType]: { id: 1 } as never } })
    span.setAttribute(SPAN_ATTRIBUTES.jobVersion, 3)
    span.setAttribute(SPAN_ATTRIBUTES.operationKey, "k".repeat(MAX_SPAN_ATTRIBUTE_LENGTH + 50))
    span.setAttribute(SPAN_ATTRIBUTES.outcome, "request-id-123")
    span.setAttribute(SPAN_ATTRIBUTES.outcome, 1 as never)
    span.setAttribute(SPAN_ATTRIBUTES.operationKind, true as never)
    span.setAttribute(SPAN_ATTRIBUTES.errorClass, Symbol("s") as never)
    const attributes = recording.spans[0]!.attributes
    expect(attributes[SPAN_ATTRIBUTES.jobVersion]).toBe(3)
    expect(attributes[SPAN_ATTRIBUTES.operationKey]).toHaveLength(MAX_SPAN_ATTRIBUTE_LENGTH)
    expect(attributes[SPAN_ATTRIBUTES.outcome]).toBeUndefined()
    expect(attributes[SPAN_ATTRIBUTES.operationKind]).toBe(true)
    expect(attributes[SPAN_ATTRIBUTES.errorClass]).toBeUndefined()
    expect(attributes[SPAN_ATTRIBUTES.jobType]).toBeUndefined()
  })

  it("keeps the exact length of a string within the bound", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "xonava.test", { kind: "internal" })
    span.setAttribute(SPAN_ATTRIBUTES.operationKey, "k".repeat(MAX_SPAN_ATTRIBUTE_LENGTH))
    expect(recording.spans[0]!.attributes[SPAN_ATTRIBUTES.operationKey]).toHaveLength(MAX_SPAN_ATTRIBUTE_LENGTH)
  })
})

describe("guarded span lifecycle", () => {
  it("ends once and ignores later calls", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "xonava.test", { kind: "internal" })
    span.end("ok")
    span.end("error")
    span.setAttribute(SPAN_ATTRIBUTES.operationKey, "late")
    span.recordError({ code: "X", className: "Y" })
    const recorded = recording.spans[0]!
    expect(recorded.status).toBe("ok")
    expect(recorded.attributes).toEqual({})
    expect(recorded.errors).toEqual([])
  })

  it("endSpanOk / endSpanError / endSpanFailed set the outcome and never the message", () => {
    const recording = createRecordingTracing()
    endSpanOk(startSpan(recording, "a", { kind: "internal" }))
    endSpanError(startSpan(recording, "b", { kind: "internal" }), new ValidationError("tenant-999 leaked"))
    endSpanFailed(startSpan(recording, "c", { kind: "internal" }), { code: "JOB_FAILED", className: "JobOutcome" })
    const [a, b, c] = recording.spans
    expect(a).toMatchObject({ status: "ok", attributes: { [SPAN_ATTRIBUTES.outcome]: "ok" } })
    expect(b).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.outcome]: "error", [SPAN_ATTRIBUTES.errorCode]: "VALIDATION_ERROR", [SPAN_ATTRIBUTES.errorClass]: "ValidationError" }, errors: [{ code: "VALIDATION_ERROR", className: "ValidationError" }] })
    expect(c).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "JOB_FAILED" } })
    expect(JSON.stringify(recording.spans)).not.toContain("tenant-999")
  })

  it("sanitizes a failure handed to recordError", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "a", { kind: "internal" })
    span.recordError({ code: "has a message with tenant-1", className: "ok_Name" })
    expect(recording.spans[0]!.errors).toEqual([{ code: "UNKNOWN", className: "ok_Name" }])
  })

  it("runInSpan ends ok with the result and rethrows the work's own error", async () => {
    const recording = createRecordingTracing()
    await expect(runInSpan(recording, "ok", { kind: "internal" }, async () => 42)).resolves.toBe(42)
    const failure = new ValidationError("nope")
    await expect(runInSpan(recording, "bad", { kind: "internal" }, async () => { throw failure })).rejects.toBe(failure)
    expect(recording.spans.map((span) => span.status)).toEqual(["ok", "error"])
  })

  it("passes a local parent through and drops a foreign handle", () => {
    const recording = createRecordingTracing()
    const parent = startSpan(recording, "parent", { kind: "internal" })
    startSpan(recording, "child", { kind: "internal", parent })
    startSpan(recording, "orphan", { kind: "internal", parent: { setAttribute() {}, recordError() {}, end() {} } })
    expect(recording.spans[1]!.parentSpanId).toBe(recording.spans[0]!.spanId)
    expect(recording.spans[2]!.parentSpanId).toBeUndefined()
  })

  it("passes only a valid remote context as a parent", () => {
    const recording = createRecordingTracing()
    startSpan(recording, "remote", { kind: "consumer", parent: { traceparent: VALID } })
    startSpan(recording, "bad", { kind: "consumer", parent: { traceparent: "garbage" } })
    expect(recording.spans[0]).toMatchObject({ traceId: TRACE, parentSpanId: SPAN })
    expect(recording.spans[1]!.parentSpanId).toBeUndefined()
  })
})

describe("a throwing tracer", () => {
  const hostile = (): TracingPort => ({
    startSpan: () => { throw new Error("tracer down") },
    inject: () => { throw new Error("tracer down") },
    extract: () => { throw new Error("tracer down") },
  })

  it("is contained at every port call", () => {
    const guarded = guardTracing(hostile())
    const span = guarded.startSpan("x", { kind: "internal" })
    expect(() => { span.setAttribute(SPAN_ATTRIBUTES.outcome, "ok"); span.recordError({ code: "A", className: "B" }); span.end("ok") }).not.toThrow()
    expect(injectTraceContext(hostile(), span)).toBeUndefined()
    expect(guarded.extract({ traceparent: VALID })).toBeUndefined()
  })

  it("is contained when the handle's methods throw or startSpan returns nothing", () => {
    const throwingHandle: SpanHandle = { setAttribute: () => { throw new Error("x") }, recordError: () => { throw new Error("x") }, end: () => { throw new Error("x") } }
    const span = startSpan({ startSpan: () => throwingHandle, inject() {}, extract: () => undefined }, "x", { kind: "internal" })
    expect(() => { span.setAttribute(SPAN_ATTRIBUTES.outcome, "ok"); span.recordError({ code: "A", className: "B" }); span.end("ok") }).not.toThrow()
    const empty = startSpan({ startSpan: () => undefined as never, inject() {}, extract: () => undefined }, "x", { kind: "internal" })
    expect(() => empty.end("ok")).not.toThrow()
  })

  it("does not trust what a port injects or extracts", () => {
    const lying: TracingPort = {
      startSpan: () => ({ setAttribute() {}, recordError() {}, end() {} }),
      inject: (carrier) => { carrier.traceparent = "not-a-traceparent"; carrier.tracestate = "x=y" },
      extract: () => ({ traceparent: "<script>" }),
    }
    const guarded = guardTracing(lying)
    expect(injectTraceContext(lying, guarded.startSpan("x", { kind: "internal" }))).toBeUndefined()
    expect(guarded.extract({ traceparent: VALID })).toBeUndefined()
    expect(guarded.extract({ traceparent: "malformed" })).toBeUndefined()
  })

  it("injects the validated context of a span", () => {
    const recording = createRecordingTracing()
    const span = startSpan(recording, "x", { kind: "producer" })
    const context = injectTraceContext(recording, span)
    expect(context?.traceparent).toBe(`00-${recording.spans[0]!.traceId}-${recording.spans[0]!.spanId}-01`)
    expect(injectTraceContext(recording, undefined)).toBeUndefined()
  })

  it("memoises the guard per port and returns the no-op port unwrapped", () => {
    const port = createRecordingTracing()
    expect(guardTracing(port)).toBe(guardTracing(port))
    const noop = createNoopTracing()
    expect(guardTracing(undefined)).toBe(guardTracing(undefined))
    expect(guardTracing(undefined).startSpan("x", { kind: "internal" })).toBe(guardTracing(undefined).startSpan("y", { kind: "internal" }))
    expect(guardTracing(noop)).not.toBe(guardTracing(undefined)) // a distinct no-op port is still guarded
    expect(noop.extract({ traceparent: VALID })).toBeUndefined()
    expect(() => noop.inject({})).not.toThrow()
  })
})
