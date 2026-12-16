import { describe, expect, it, vi } from "vitest"
import { ZodError } from "zod"
import { CapabilityError, ForbiddenError, OptimisticConcurrencyError, PreconditionRequiredError, PublicBusinessError, RequiredHeaderMissingError, RetryablePersistenceError, UnauthorizedError, ValidationError, SchemaValidationError } from "@xonava/core/domain"
import { createFrameworkErrorHandler } from "../handleFrameworkCoreError"
import { frameworkErrorResponse, setRequestErrorReporter } from "../requestErrorReporter"
import * as publicHttp from "../index"
import { ReadConsistencyUnprovableError } from "@xonava/core/query"
import { RequestBodyNotAcceptedError, RequestBodyTooLargeError, UnsupportedMediaTypeError } from "../requestBody"

async function responseBody(response: Response): Promise<unknown> {
  const body: unknown = await response.json()
  return body
}

describe("framework HTTP error serialization", () => {
  it.each([
    [new UnauthorizedError("credential detail", { userId: "user-1" }), 401, { error: "Unauthorized", code: "UNAUTHORIZED" }],
    [new ForbiddenError("ABAC policy detail", { policy: "secret-policy", fields: ["ssn"] }), 403, { error: "Forbidden", code: "FORBIDDEN" }],
    [new CapabilityError("tenant.module:manage", { moduleKey: "tenant.module" }), 403, { error: "Forbidden", code: "CAPABILITY_REQUIRED" }],
  ] as const)("sanitizes %s responses", async (error, status, expected) => {
    const reportError = vi.fn()
    const response = createFrameworkErrorHandler({ reportError })(error)

    expect(response.status).toBe(status)
    expect(await responseBody(response)).toEqual(expected)
    expect(reportError).toHaveBeenCalledWith(error)
  })

  it("does not leak freeform exception text on 4xx reason codes", async () => {
    const cases: Array<[unknown, number, Record<string, unknown>]> = [
      [new ValidationError("leaked validation detail", { dbPassword: "s3cret" }), 400, { error: "Validation failed", code: "VALIDATION_ERROR" }],
      [new RequestBodyTooLargeError(1024), 413, { error: "Request body is too large", code: "REQUEST_BODY_TOO_LARGE" }],
      [new UnsupportedMediaTypeError(), 415, { error: "Unsupported media type", code: "UNSUPPORTED_MEDIA_TYPE" }],
      [new RequestBodyNotAcceptedError(), 415, { error: "This operation does not accept a request body", code: "BODY_NOT_ACCEPTED" }],
    ]
    for (const [error, status, expected] of cases) {
      const response = createFrameworkErrorHandler()(error)
      expect(response.status).toBe(status)
      const body = await responseBody(response)
      expect(body).not.toMatchObject({ error: expect.stringContaining("leaked") as unknown })
      expect(body).toEqual(expected)
    }
  })

  it("refuses a body sent to an operation that accepts none with BODY_NOT_ACCEPTED", async () => {
    const response = createFrameworkErrorHandler()(new RequestBodyNotAcceptedError())
    expect(response.status).toBe(415)
    expect(await responseBody(response)).toEqual({
      error: "This operation does not accept a request body",
      code: "BODY_NOT_ACCEPTED",
    })
  })

  it("sanitizes ZodError issues and never returns raw issues", async () => {
    const zodError = new ZodError([
      {
        code: "custom",
        path: ["a", 1, "nested"],
        message: "boom",
        secret: "do-not-leak",
        input: { confidential: true },
      } as never,
    ])
    const response = createFrameworkErrorHandler()(zodError)
    expect(response.status).toBe(400)

    const body = await responseBody(response)
    expect(body).toEqual({
      error: "Validation failed",
      code: "VALIDATION_ERROR",
      details: [{ code: "custom", path: "a.1.nested", message: "boom" }],
    })
    expect(JSON.stringify(body)).not.toContain("do-not-leak")
  })

  it("maps a ZodError from another zod installation to 400 VALIDATION_ERROR", async () => {
    class ZodError extends Error {
      name = "ZodError"
      issues = [{ code: "too_small", path: ["items", 0, "qty"], message: "Too small" }]
    }
    const response = createFrameworkErrorHandler()(new ZodError("foreign"))
    expect(response.status).toBe(400)
    expect(await responseBody(response)).toEqual({
      error: "Validation failed",
      code: "VALIDATION_ERROR",
      details: [{ code: "too_small", path: "items.0.qty", message: "Too small" }],
    })
  })

  it("sanitizes hostile foreign issue shapes without echoing their extra data", async () => {
    class ZodError extends Error {
      name = "ZodError"
      issues = [
        { path: "not-an-array", message: { leaked: "secret" }, received: "secret" },
        { code: { leaked: "secret" }, path: ["a", { leaked: "secret" }, 2], message: "ok" },
      ]
    }
    const response = createFrameworkErrorHandler()(new ZodError("foreign"))
    expect(response.status).toBe(400)
    const body = await responseBody(response)
    expect(body).toEqual({
      error: "Validation failed",
      code: "VALIDATION_ERROR",
      details: [
        { code: "invalid", path: "", message: "Invalid value" },
        { code: "invalid", path: "a.2", message: "ok" },
      ],
    })
    expect(JSON.stringify(body)).not.toContain("secret")
  })

  it("keeps an Error named ZodError without an issues array as an internal error", async () => {
    const response = createFrameworkErrorHandler()(Object.assign(new Error("fake"), { name: "ZodError" }))
    expect(response.status).toBe(500)
    expect(await responseBody(response)).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
  })

  it("routes 413/415 and capability responses through metadata decoration", () => {
    const metadata = { requestId: "req-123", correlationId: "corr-456" }
    const cases = [
      createFrameworkErrorHandler()(new RequestBodyTooLargeError(1024), metadata),
      createFrameworkErrorHandler()(new UnsupportedMediaTypeError(), metadata),
      createFrameworkErrorHandler()(new RequestBodyNotAcceptedError(), metadata),
      createFrameworkErrorHandler()(new CapabilityError("tenant.module:manage", { moduleKey: "tenant.module" }), metadata),
    ]
    for (const response of cases) {
      expect(response.headers.get("x-request-id")).toBe("req-123")
      expect(response.headers.get("x-correlation-id")).toBe("corr-456")
    }
    expect(cases.map((response) => response.status)).toEqual([413, 415, 415, 403])
  })

  it("maps framework errors only from canonical metadata",async()=>{const conflict=await createFrameworkErrorHandler()(new OptimisticConcurrencyError("table users version leaked")).json();expect(conflict).toEqual({error:"Conflict",code:"OPTIMISTIC_CONCURRENCY_FAILED"});const unavailable=createFrameworkErrorHandler()(new RetryablePersistenceError("postgres host leaked"));expect(unavailable.status).toBe(503);expect(await unavailable.json()).toEqual({error:"Service temporarily unavailable",code:"SERVICE_UNAVAILABLE"})})

  describe("public error contract", () => {
    it("returns the code, message and fields of a PublicBusinessError", async () => {
      const response = createFrameworkErrorHandler()(new PublicBusinessError({ publicCode: "ORDER_ALREADY_SHIPPED", publicMessage: "This order has already shipped", fields: ["orderId"] }, { secret: "x" }))
      expect(response.status).toBe(400)
      expect(await responseBody(response)).toEqual({ error: "This order has already shipped", code: "ORDER_ALREADY_SHIPPED", details: { fields: ["orderId"] } })
    })

    it("keeps the generic body for a plain business rule error, unknown errors and forbidden errors", async () => {
      const forbidden = createFrameworkErrorHandler()(new ForbiddenError("policy detail", { fields: ["ssn"] }))
      expect(forbidden.status).toBe(403)
      expect(await responseBody(forbidden)).toEqual({ error: "Forbidden", code: "FORBIDDEN" })
      const unknown = createFrameworkErrorHandler()(new Error("boom"))
      expect(unknown.status).toBe(500)
      expect(await responseBody(unknown)).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    })

    it("maps header errors to 400 and 428 with details.header", async () => {
      const missing = createFrameworkErrorHandler()(new RequiredHeaderMissingError("Idempotency-Key"))
      expect(missing.status).toBe(400)
      expect(await responseBody(missing)).toEqual({ error: "A required request header is missing", code: "REQUIRED_HEADER_MISSING", details: { header: "Idempotency-Key" } })
      const precondition = createFrameworkErrorHandler()(new PreconditionRequiredError("If-Match"))
      expect(precondition.status).toBe(428)
      expect(await responseBody(precondition)).toEqual({ error: "A precondition header is required", code: "PRECONDITION_REQUIRED", details: { header: "If-Match" } })
    })
  })

  it("answers a SchemaValidationError with 400 and its sanitized issues, without reporting it", async () => {
    const reportError = vi.fn()
    const symbol = Symbol("s")
    const error = new SchemaValidationError([
      { message: "Expected a string", path: ["items", 0, "name"] },
      { message: "m".repeat(400), path: ["p".repeat(250)] },
      { message: "symbol key", path: [symbol] },
      { message: "root", path: [] },
    ])
    const response = createFrameworkErrorHandler({ reportError })(error, { requestId: "req-1", correlationId: "cor-1" })
    expect(response.status).toBe(400)
    expect(response.headers.get("x-request-id")).toBe("req-1")
    expect(response.headers.get("x-correlation-id")).toBe("cor-1")
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(await responseBody(response)).toEqual({
      error: "Validation failed",
      code: "VALIDATION_ERROR",
      details: [
        { code: "invalid", path: "items.0.name", message: "Expected a string" },
        { code: "invalid", path: "p".repeat(200), message: "m".repeat(300) },
        { code: "invalid", path: "Symbol(s)", message: "symbol key" },
        { code: "invalid", path: "", message: "root" },
      ],
    })
    expect(reportError).not.toHaveBeenCalled()
  })

  it("answers a plain ValidationError without issue details", async () => {
    const response = createFrameworkErrorHandler()(new ValidationError("internal detail"))
    expect(await responseBody(response)).toEqual({ error: "Validation failed", code: "VALIDATION_ERROR" })
  })
})

describe("read consistency refusals", () => {
  it.each([
    ["lag-exceeded", "Read replica lag exceeds the requested bound", "READ_LAG_EXCEEDED"],
    ["lag-unknown", "Read replica lag could not be determined", "READ_LAG_UNKNOWN"],
  ] as const)("answers %s with a retryable 503 and no internal detail", async (reason, message, code) => {
    const reportError = vi.fn()
    const response = createFrameworkErrorHandler({ reportError })(new ReadConsistencyUnprovableError("bounded-stale", reason, "replica-7 is 91000 ms behind"), { requestId: "r1", correlationId: "c1" })
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("1")
    expect(response.headers.get("x-request-id")).toBe("r1")
    expect(await responseBody(response)).toEqual({ error: message, code })
    // A replica that is behind is a condition to retry, not a fault to page about.
    expect(reportError).not.toHaveBeenCalled()
  })

  it.each(["source-not-proven", "no-source", "no-transaction", "transaction-source-unavailable"] as const)("keeps %s a 500 configuration error without a retry hint", async (reason) => {
    const reportError = vi.fn()
    const response = createFrameworkErrorHandler({ reportError })(new ReadConsistencyUnprovableError("bounded-stale", reason))
    expect(response.status).toBe(500)
    expect(response.headers.get("retry-after")).toBeNull()
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(await responseBody(response))).not.toContain("not proven")
  })
})

describe("reporter containment and request-scoped reporters", () => {
  it.each([
    ["throws", () => { throw new Error("reporter detail") }],
    ["rejects", () => Promise.reject(new Error("reporter detail"))],
    ["returns a non-thenable value", () => 42 as unknown as void],
  ] as const)("answers the same response when the reporter %s", async (_how, report) => {
    const reportError = vi.fn(report)
    const response = createFrameworkErrorHandler({ reportError })(new Error("boom"))
    expect(response.status).toBe(500)
    expect(await responseBody(response)).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it("reports through the reporter set for the request and through none for another", async () => {
    const reportError = vi.fn()
    const mine = new Request("https://x.test/a")
    const other = new Request("https://x.test/a")
    setRequestErrorReporter(mine, reportError)
    setRequestErrorReporter(other, undefined)
    const error = new ForbiddenError("nope")
    expect(frameworkErrorResponse(error, mine).status).toBe(403)
    expect(frameworkErrorResponse(error, other).status).toBe(403)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(error)
  })

  it("keeps the first reporter registered for a request and ignores a later one", () => {
    const first = vi.fn()
    const second = vi.fn()
    const request = new Request("https://x.test/a")
    setRequestErrorReporter(request, first)
    setRequestErrorReporter(request, second)
    frameworkErrorResponse(new ForbiddenError("nope"), request)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it("does not expose the request reporter registry from the public http export", () => {
    expect(Object.keys(publicHttp)).not.toContain("setRequestErrorReporter")
    expect(Object.keys(publicHttp)).not.toContain("frameworkErrorResponse")
  })

  it("carries response metadata and never reports a 4xx refusal", () => {
    const reportError = vi.fn()
    const request = new Request("https://x.test/a")
    setRequestErrorReporter(request, reportError)
    const response = frameworkErrorResponse(new ValidationError("bad"), request, { requestId: "r9", correlationId: "c9" })
    expect(response.status).toBe(400)
    expect(response.headers.get("x-request-id")).toBe("r9")
    expect(reportError).not.toHaveBeenCalled()
  })
})
