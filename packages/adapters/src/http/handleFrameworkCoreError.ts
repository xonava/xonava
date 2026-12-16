import { ZodError } from "zod"
import { FrameworkCoreError, PublicBusinessError, SchemaValidationError, type FrameworkCoreErrorCode } from "@xonava/core/domain"
import { ReadConsistencyUnprovableError } from "@xonava/core/query"
import { InvalidJsonError, RequestBodyNotAcceptedError, RequestBodyTooLargeError, UnsupportedMediaTypeError } from "./requestBody"

export function frameworkJson<T>(data: T, init: ResponseInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("content-type", "application/json; charset=utf-8")
  headers.set("cache-control", "no-store")
  return Response.json(data, { ...init, headers })
}

export interface FrameworkErrorHandlerOptions {
  /**
   * Receives unexpected errors (anything that is not a framework error, answered 500) and framework errors answered
   * 5xx, 401 or 403. Other refusals (validation, conflict, not found, rate limit, body and media-type refusals, a replica
   * that cannot prove a read bound) are expected outcomes and are not reported. A reporter that throws or rejects never
   * changes the response; the failure is dropped. The client never receives the reported error.
   */
  reportError?: (error: unknown) => void | PromiseLike<void>
}

/** The application's reporter for the request being served, set by the server adapter that received it. */
const requestReporters = new WeakMap<Request, NonNullable<FrameworkErrorHandlerOptions["reportError"]>>()

/** Called by the adapters (through invokeHttpHandler) so CRUD and write handlers report through the app's `reportError`. */
export function setRequestErrorReporter(request: Request, reportError: FrameworkErrorHandlerOptions["reportError"]): void {
  if (reportError) requestReporters.set(request, reportError)
}

/**
 * Maps an error to the framework's error response using the reporter of the adapter that received `request`.
 * Every handler that answers errors itself goes through here; there is no handler-level default reporter.
 */
export function frameworkErrorResponse(error: unknown, request: Request, metadata?: FrameworkResponseMetadata): Response {
  const reportError = requestReporters.get(request)
  return createFrameworkErrorHandler(reportError ? { reportError } : {})(error, metadata)
}

function safeReport(reportError: (error: unknown) => void | PromiseLike<void>, error: unknown): void {
  try {
    void Promise.resolve(reportError(error)).catch(() => {})
  } catch {
    // A failing reporter must not change the response or surface its own details.
  }
}

export type FrameworkResponseMetadata = { requestId: string; correlationId: string }

const MAX_ISSUE_PATH_LENGTH = 200
const MAX_ISSUE_MESSAGE_LENGTH = 300

function formatIssuePath(path: readonly (string | number | symbol)[]): string {
  const joined = path.map((segment) => String(segment)).join(".")
  return joined.length > MAX_ISSUE_PATH_LENGTH ? joined.slice(0, MAX_ISSUE_PATH_LENGTH) : joined
}

type ZodLikeError = { issues: readonly unknown[] }

/**
 * Schemas built with another zod installation (or zod 3) throw errors that fail `instanceof ZodError`.
 * Recognize them by name and by an issues array of objects instead.
 */
function isZodLikeError(error: unknown): error is ZodLikeError {
  if (error instanceof ZodError) return true
  if (!(error instanceof Error) || error.name !== "ZodError") return false
  const issues: unknown = (error as { issues?: unknown }).issues
  return Array.isArray(issues) && issues.every((issue) => typeof issue === "object" && issue !== null)
}

function sanitizeIssue(issue: unknown) {
  const record = issue as { code?: unknown; path?: unknown; message?: unknown }
  const code = typeof record.code === "string" ? record.code : "invalid"
  const rawPath: unknown[] = Array.isArray(record.path) ? record.path : []
  const segments = rawPath.filter((segment): segment is string | number | symbol =>
    typeof segment === "string" || typeof segment === "number" || typeof segment === "symbol")
  const message = typeof record.message === "string" ? record.message : "Invalid value"
  return {
    code,
    path: formatIssuePath(segments),
    message: message.slice(0, MAX_ISSUE_MESSAGE_LENGTH),
  }
}

const HTTP_STATUS_BY_FRAMEWORK_CODE: Readonly<Record<FrameworkCoreErrorCode, number>> = Object.freeze({
  UNAUTHORIZED: 401, FORBIDDEN: 403, CAPABILITY_REQUIRED: 403,
  VALIDATION_ERROR: 400, BAD_REQUEST: 400,
  CONFLICT: 409, OPTIMISTIC_CONCURRENCY_FAILED: 409, STALE_CLAIM: 409,
  NOT_FOUND: 404, RATE_LIMIT_EXCEEDED: 429, RETRYABLE_PERSISTENCE_ERROR: 503,
  PERSISTENCE_ERROR: 500, RUNTIME_CAPABILITY_REQUIRED: 500, CONFIGURATION_ERROR: 500,
  INVALID_POLICY_CONFIGURATION: 500, AUDIT_SINK_MISSING: 500, AUDIT_ACTOR_MISSING: 500,
  OUTBOX_SINK_MISSING: 500, OPERATION_CONTEXT_INACTIVE: 500, EFFECT_REGISTRATION_CLOSED: 500,
  EFFECT_COLLECTOR_DISPOSED: 500, EFFECTS_ALREADY_DRAINED: 500, UNTYPED_EFFECT: 500, EFFECT_NOT_DEFERRABLE: 500,
  TIMEOUT: 504, UNAVAILABLE: 503, CANCELLED: 503,
  REQUIRED_HEADER_MISSING: 400, PRECONDITION_REQUIRED: 428, IDEMPOTENCY_KEY_NOT_ALLOWED: 400,
})

export function frameworkErrorHttpStatus(code: FrameworkCoreErrorCode): number {
  return HTTP_STATUS_BY_FRAMEWORK_CODE[code]
}

/** Default Retry-After (seconds) for 503 responses without an explicit hint. */
export const DEFAULT_UNAVAILABLE_RETRY_AFTER_SECONDS = 1

function retryAfterHeader(error: FrameworkCoreError, status: number): Record<string, string> | undefined {
  const metadata = error.safeMetadata
  const ms = metadata.retryAfterMs
  const seconds = metadata.retryAfterSeconds
  const hint = typeof ms === "number" && Number.isFinite(ms) && ms >= 0
    ? Math.ceil(ms / 1000)
    : typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
      ? Math.ceil(seconds)
      : undefined
  if (hint !== undefined) return { "Retry-After": String(hint) }
  return status === 503 ? { "Retry-After": String(DEFAULT_UNAVAILABLE_RETRY_AFTER_SECONDS) } : undefined
}

export function createFrameworkErrorHandler(options: FrameworkErrorHandlerOptions = {}) {
  const report = (error: unknown) => { if (options.reportError) safeReport(options.reportError, error) }
  return (error: unknown, metadata?: FrameworkResponseMetadata): Response => {
    const finish = (response: Response): Response => {
      if (metadata?.requestId) response.headers.set("x-request-id", metadata.requestId)
      if (metadata?.correlationId) response.headers.set("x-correlation-id", metadata.correlationId)
      return response
    }
    const json = <T>(data: T, init?: ResponseInit) => finish(frameworkJson(data, init))
    if (error instanceof InvalidJsonError) {
      return json({ error: "Invalid JSON body", code: error.code }, { status: 400 })
    }

    if (error instanceof RequestBodyTooLargeError) {
      return json({ error: "Request body is too large", code: error.code }, { status: 413 })
    }

    if (error instanceof UnsupportedMediaTypeError) {
      return json({ error: "Unsupported media type", code: error.code }, { status: 415 })
    }

    if (error instanceof RequestBodyNotAcceptedError) {
      return json({ error: "This operation does not accept a request body", code: error.code }, { status: 415 })
    }

    if (error instanceof SchemaValidationError) {
      return json({
        error: "Validation failed",
        code: "VALIDATION_ERROR",
        details: error.issues.map(sanitizeIssue),
      }, { status: 400 })
    }

    // A replica that cannot prove the requested bound right now: the same request may succeed once it catches up.
    if (error instanceof ReadConsistencyUnprovableError && (error.reason === "lag-exceeded" || error.reason === "lag-unknown")) {
      const exceeded = error.reason === "lag-exceeded"
      return json(
        { error: exceeded ? "Read replica lag exceeds the requested bound" : "Read replica lag could not be determined", code: exceeded ? "READ_LAG_EXCEEDED" : "READ_LAG_UNKNOWN" },
        { status: 503, headers: { "Retry-After": String(DEFAULT_UNAVAILABLE_RETRY_AFTER_SECONDS) } },
      )
    }

    if (error instanceof FrameworkCoreError) {
      const status = frameworkErrorHttpStatus(error.code)
      if (status >= 500 || status === 401 || status === 403) report(error)
      const headers = status === 429 || status === 503 ? retryAfterHeader(error, status) : undefined
      const details = error instanceof PublicBusinessError
        ? { fields: [...error.fields] }
        : (error.code === "REQUIRED_HEADER_MISSING" || error.code === "PRECONDITION_REQUIRED" || error.code === "IDEMPOTENCY_KEY_NOT_ALLOWED") && typeof error.safeMetadata.header === "string"
          ? { header: error.safeMetadata.header }
          : undefined
      return json({ error:error.safeMessage,code:error.publicCode,...(details?{details}:{}) }, { status,...(headers?{headers}:{}) })
    }

    if (isZodLikeError(error)) {
      return json({
        error: "Validation failed",
        code: "VALIDATION_ERROR",
        details: error.issues.map(sanitizeIssue),
      }, { status: 400 })
    }

    report(error)
    return json({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" }, { status: 500 })
  }
}

export { InvalidJsonError, RequestBodyNotAcceptedError, RequestBodyTooLargeError, UnsupportedMediaTypeError, parseJsonBodySafely } from "./requestBody"
