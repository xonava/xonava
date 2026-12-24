import { describe, expect, it, vi } from "vitest"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"
import { encodeDurableExecutionAuthority } from "../../security/durableExecutionAuthority"
import {
  MAX_STORED_TRACE_CONTEXT_LENGTH,
  SPAN_NAMES,
  bindAuthorityTraceContext,
  decodeStoredTraceContext,
  encodeStoredTraceContext,
  guardTracing,
  type SpanHandle,
  type TracingPort,
} from "../tracing"

const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
const other = "00-1af7651916cd43dd8448eb211c80319c-c7ad6b7169203331-01"

describe("stored trace context", () => {
  it("round-trips a valid context and keeps a valid tracestate", () => {
    const stored = encodeStoredTraceContext({ traceparent, tracestate: "a=1" })!
    expect(decodeStoredTraceContext(stored)).toEqual({ traceparent, tracestate: "a=1" })
  })

  it("stores nothing for an absent or invalid context", () => {
    expect(encodeStoredTraceContext(undefined)).toBeNull()
    expect(encodeStoredTraceContext({ traceparent: "00-abc" })).toBeNull()
    expect(encodeStoredTraceContext(undefined, {})).toBeNull()
  })

  it.each([
    ["not a string", 5],
    ["not JSON", "{"],
    ["JSON null", "null"],
    ["a bare traceparent", traceparent],
    ["an invalid traceparent", JSON.stringify({ traceparent: "00-" + "0".repeat(32) + "-b7ad6b7169203331-01" })],
    ["over long", JSON.stringify({ traceparent, filler: "x".repeat(MAX_STORED_TRACE_CONTEXT_LENGTH) })],
  ])("reads %s as no context", (_name, value) => {
    expect(decodeStoredTraceContext(value)).toBeUndefined()
  })

  it("carries the capturing operation's context with the authority object, never inside the authority", () => {
    const authority = testAuthority({ kind: "tenant", tenantId: "tenant-1" })
    bindAuthorityTraceContext(authority, { traceparent })
    expect(decodeStoredTraceContext(encodeStoredTraceContext(undefined, authority))).toEqual({ traceparent })
    expect(encodeDurableExecutionAuthority(authority)).not.toContain("0af7651916cd43dd")
    // A copy is another object: it carries nothing (and no store accepts it as authority either).
    expect(encodeStoredTraceContext(undefined, { ...authority })).toBeNull()
    expect(encodeStoredTraceContext(undefined, JSON.parse(JSON.stringify(authority)) as object)).toBeNull()
  })

  it("prefers the explicit context, and binds nothing for an absent one", () => {
    const authority = testAuthority({ kind: "tenant", tenantId: "tenant-1" })
    bindAuthorityTraceContext(authority, undefined)
    expect(encodeStoredTraceContext(undefined, authority)).toBeNull()
    bindAuthorityTraceContext(authority, { traceparent })
    expect(decodeStoredTraceContext(encodeStoredTraceContext({ traceparent: other }, authority))).toEqual({ traceparent: other })
  })
})

describe("a tracing port written as async", () => {
  it.each([
    ["rejects", () => Promise.reject(new Error("down"))],
    ["never settles", () => new Promise<never>(() => undefined)],
  ])("that %s is not awaited and leaves no rejection unhandled", async (_name, answer) => {
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const asyncPort = { startSpan: answer, inject: answer, extract: answer } as unknown as TracingPort
    const tracing = guardTracing(asyncPort)
    const span = tracing.startSpan(SPAN_NAMES.operation, { kind: "internal" })
    span.setAttribute("xonava.operation.key", "k")
    span.end("ok")
    tracing.inject({}, span)
    expect(tracing.extract({ traceparent })).toBeUndefined()

    const handle = { setAttribute: answer, recordError: answer, end: answer } as unknown as SpanHandle
    const half = guardTracing({ startSpan: () => handle, inject: () => undefined, extract: () => undefined })
    const inner = half.startSpan(SPAN_NAMES.operation, { kind: "internal" })
    inner.setAttribute("xonava.operation.key", "k")
    inner.recordError({ code: "X", className: "Error" })
    inner.end("error")
    await new Promise((resolve) => setTimeout(resolve, 10))
    process.off("unhandledRejection", unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })
})
