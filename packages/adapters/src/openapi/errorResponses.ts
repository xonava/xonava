import type { OpenApiJsonObject } from "./types"
import { READ_FALLBACK_HEADER, READ_LAG_HEADER, READ_SOURCE_HEADER } from "../http/crudHandlers/readConsistency"

/** The error envelope every failed handler answers with (`createFrameworkErrorHandler`). */
export const ERROR_SCHEMA_NAME = "Error"

export const ERROR_SCHEMA: OpenApiJsonObject = {
  type: "object",
  description: "The error envelope: a safe message, a stable code and, for some errors, details.",
  properties: {
    error: { type: "string" },
    code: { type: "string" },
    details: {
      oneOf: [
        { type: "array", items: { $ref: "#/components/schemas/ErrorIssue" } },
        { type: "object", properties: { header: { type: "string" } }, required: ["header"], additionalProperties: false },
        { type: "object", properties: { fields: { type: "array", items: { type: "string" } } }, required: ["fields"], additionalProperties: false },
      ],
    },
  },
  required: ["error", "code"],
  additionalProperties: false,
}

export const ERROR_ISSUE_SCHEMA: OpenApiJsonObject = {
  type: "object",
  description: "One validation issue.",
  properties: { code: { type: "string" }, path: { type: "string" }, message: { type: "string" } },
  required: ["code", "path", "message"],
  additionalProperties: false,
}

export type CrudAction = "list" | "detail" | "create" | "update" | "delete"

export interface ErrorShape {
  /** The name of the response component; one name always means one set of codes. */
  readonly name: string
  readonly status: number
  readonly description: string
  readonly codes: readonly string[]
  /** `Retry-After` response header: always sent (503) or sent when the error carries a hint (429). */
  readonly retryAfter?: "always" | "sometimes"
}

export interface ErrorContext {
  readonly action: CrudAction
  /** `Idempotency-Key` is required, so a request without it is refused with 400 `REQUIRED_HEADER_MISSING`. */
  readonly idempotencyRequired: boolean
  /** The entity has a version field, so an update or a delete needs `If-Match`. */
  readonly versioned: boolean
  /** The entity configures a rate limit or a quota for the action. */
  readonly rateLimited: boolean
  /** The route answers 404 while its feature flag is off. */
  readonly flagged?: boolean
  /** The read route accepts `bounded-stale`, so it can answer 503 `READ_LAG_EXCEEDED` or `READ_LAG_UNKNOWN`. */
  readonly boundedStale?: boolean
  /** The route is public: there is no session to be missing, so it never answers 401, and it is always rate limited. */
  readonly public?: boolean
}

function shape(name: string, status: number, description: string, codes: readonly string[], retryAfter?: ErrorShape["retryAfter"]): ErrorShape {
  return retryAfter === undefined ? { name, status, description, codes } : { name, status, description, codes, retryAfter }
}

/** Every named error response the document knows. One name always means one status with one set of codes (sorted); `routeErrorShapes` reuses them by status and codes. */
const KNOWN_SHAPES: readonly ErrorShape[] = [
  shape("ValidationFailed", 400, "The request is invalid.", ["VALIDATION_ERROR"]),
  shape("InvalidRequestKeyRequired", 400, "The request is invalid.", ["BAD_REQUEST", "INVALID_JSON", "REQUIRED_HEADER_MISSING", "VALIDATION_ERROR"]),
  shape("InvalidRequest", 400, "The request is invalid.", ["BAD_REQUEST", "INVALID_JSON", "VALIDATION_ERROR"]),
  shape("Unauthorized", 401, "The caller has no session.", ["UNAUTHORIZED"]),
  shape("Forbidden", 403, "The caller may not do this.", ["CAPABILITY_REQUIRED", "FORBIDDEN"]),
  shape("NotFound", 404, "The record does not exist in the caller's scope.", ["NOT_FOUND"]),
  shape("Conflict", 409, "The write conflicts with the stored state or with an earlier use of the Idempotency-Key.", ["CONFLICT"]),
  shape("VersionConflict", 409, "The write conflicts with the stored state or with an earlier use of the Idempotency-Key.", ["CONFLICT", "OPTIMISTIC_CONCURRENCY_FAILED"]),
  shape("PayloadTooLarge", 413, "The request body is too large.", ["REQUEST_BODY_TOO_LARGE"]),
  shape("BodyNotAccepted", 415, "The request has a body, which a delete does not accept.", ["BODY_NOT_ACCEPTED"]),
  shape("UnsupportedMediaType", 415, "The content type of the request body is not accepted (JSON and text must be UTF-8).", ["UNSUPPORTED_MEDIA_TYPE"]),
  shape("PreconditionRequired", 428, "The If-Match header is required.", ["PRECONDITION_REQUIRED"]),
  shape("TooManyRequests", 429, "The rate limit is exceeded.", ["RATE_LIMIT_EXCEEDED"], "sometimes"),
  shape("InternalServerError", 500, "The server failed.", ["INTERNAL_SERVER_ERROR"]),
  shape("ReadServiceUnavailable", 503, "The service is temporarily unavailable, or no replica can prove the requested lag bound right now. Retry after the delay.", ["CANCELLED", "READ_LAG_EXCEEDED", "READ_LAG_UNKNOWN", "SERVICE_UNAVAILABLE"], "always"),
  shape("ServiceUnavailable", 503, "The service is temporarily unavailable.", ["CANCELLED", "SERVICE_UNAVAILABLE"], "always"),
  shape("GatewayTimeout", 504, "The operation timed out.", ["TIMEOUT"]),
]
const knownShape = (name: string): ErrorShape => KNOWN_SHAPES.find((candidate) => candidate.name === name)!

/**
 * The error statuses a CRUD handler can answer with for one action, each with the public codes it carries. This is the table
 * `docs/spec/openapi.md` states; the OpenAPI behaviour check in `@xonava/testing` holds the handlers to it.
 */
export function errorShapes(context: ErrorContext): readonly ErrorShape[] {
  const { action } = context
  const write = action === "create" || action === "update" || action === "delete"
  const shapes: ErrorShape[] = []
  shapes.push(knownShape(!write ? "ValidationFailed" : context.idempotencyRequired ? "InvalidRequestKeyRequired" : "InvalidRequest"))
  if (context.public !== true) shapes.push(knownShape("Unauthorized"))
  shapes.push(knownShape("Forbidden"))
  if ((action !== "list" && action !== "create") || context.flagged === true) shapes.push(knownShape("NotFound"))
  if (write) {
    shapes.push(knownShape(action === "create" ? "Conflict" : "VersionConflict"))
    shapes.push(knownShape("PayloadTooLarge"))
    shapes.push(knownShape(action === "delete" ? "BodyNotAccepted" : "UnsupportedMediaType"))
  }
  if ((action === "update" || action === "delete") && context.versioned) shapes.push(knownShape("PreconditionRequired"))
  if (context.rateLimited) shapes.push(knownShape("TooManyRequests"))
  shapes.push(knownShape("InternalServerError"))
  shapes.push(context.boundedStale === true && !write ? knownShape("ReadServiceUnavailable") : knownShape("ServiceUnavailable"))
  shapes.push(knownShape("GatewayTimeout"))
  return shapes
}

/** What a declared route contract (a custom operation or a hand-written endpoint) says about the errors its route can answer with. */
export interface RouteErrorContext {
  /** The route is secured: a request without a session is refused with 401, and admission can refuse with 403. */
  readonly authenticated: boolean
  /** The route reads a path parameter, a query parameter or a body: a request that does not match is refused with 400 `VALIDATION_ERROR`. */
  readonly hasInput: boolean
  /** The route takes a JSON body: it can answer 400 `INVALID_JSON` and `BAD_REQUEST`, 413 and 415. */
  readonly hasBody: boolean
  /** The route takes a `binary()` or `text()` body: 415 when it names media types, 413 unless it answers 400 for a large one. */
  readonly rawBody?: { readonly checksMediaType: boolean; readonly tooLarge: 400 | 413 }
  readonly idempotencyRequired: boolean
  /** The route needs `If-Match`: 428 without it, 409 `OPTIMISTIC_CONCURRENCY_FAILED` for a stale version. */
  readonly versioned: boolean
  readonly rateLimited: boolean
  /** The codes the contract declares, by status. */
  readonly declared: Readonly<Record<string, readonly string[]>>
}

const GENERIC_DESCRIPTIONS: Readonly<Record<number, string>> = {
  404: "The resource does not exist.", 409: "The request conflicts with the stored state.", 422: "The request is well formed but the operation refuses it.",
}

/**
 * The error responses of one declared route: the framework's own statuses for what the contract declares (a session, a body, an
 * idempotency key, a version, a rate limit) plus the codes the contract adds. A status with the same codes as a CRUD response
 * shares its name; any other combination is named after its status and codes, so one name always means one set of codes.
 */
export function routeErrorShapes(context: RouteErrorContext): readonly ErrorShape[] {
  const codes = new Map<number, Set<string>>()
  const add = (status: number, values: readonly string[]): void => {
    const set = codes.get(status) ?? new Set<string>()
    for (const value of values) set.add(value)
    codes.set(status, set)
  }
  if (context.hasInput) add(400, knownShape("ValidationFailed").codes)
  if (context.hasBody) { add(400, ["BAD_REQUEST", "INVALID_JSON"]); add(413, knownShape("PayloadTooLarge").codes); add(415, knownShape("UnsupportedMediaType").codes) }
  if (context.rawBody?.tooLarge === 413) add(413, knownShape("PayloadTooLarge").codes)
  if (context.rawBody?.checksMediaType === true) add(415, knownShape("UnsupportedMediaType").codes)
  if (context.idempotencyRequired) add(400, ["REQUIRED_HEADER_MISSING"])
  if (context.authenticated) { add(401, knownShape("Unauthorized").codes); add(403, knownShape("Forbidden").codes) }
  if (context.versioned) { add(409, knownShape("VersionConflict").codes); add(428, knownShape("PreconditionRequired").codes) }
  if (context.rateLimited) add(429, knownShape("TooManyRequests").codes)
  add(500, knownShape("InternalServerError").codes)
  add(503, knownShape("ServiceUnavailable").codes)
  add(504, knownShape("GatewayTimeout").codes)
  for (const [status, declared] of Object.entries(context.declared)) add(Number(status), declared)
  return [...codes.entries()].sort(([left], [right]) => left - right).map(([status, set]) => {
    const sorted = [...set].sort()
    const known = KNOWN_SHAPES.find((candidate) => candidate.status === status && candidate.codes.length === sorted.length && candidate.codes.every((code, index) => code === sorted[index]))
    if (known !== undefined) return known
    return shape(`Error${String(status)}_${sorted.join("_")}`, status, GENERIC_DESCRIPTIONS[status] ?? "The request failed.", sorted, status === 503 ? "always" : status === 429 ? "sometimes" : undefined)
  })
}

const REQUEST_ID_HEADERS: OpenApiJsonObject = {
  "x-request-id": { description: "The request id assigned to this request.", required: true, schema: { type: "string" } },
  "x-correlation-id": { description: "The caller's x-correlation-id, or the request id.", required: true, schema: { type: "string" } },
}

export function successHeaders(): OpenApiJsonObject {
  return REQUEST_ID_HEADERS
}

/** The headers a list or detail read adds when it declared a consistency class: what served it, and how far it may trail. */
export function readSourceHeaders(): OpenApiJsonObject {
  return {
    [READ_SOURCE_HEADER]: { description: "What served the read. Sent only when the request declared a `consistency`.", required: false, schema: { type: "string", enum: ["primary", "replica"] } },
    [READ_LAG_HEADER]: { description: "The lag in milliseconds the serving source was proven to be within. Sent for a `bounded-stale` read.", required: false, schema: { type: "string", pattern: "^\\d+$" } },
    [READ_FALLBACK_HEADER]: { description: "`primary` when no replica could prove the bound and the route allowed the primary to serve it.", required: false, schema: { type: "string", enum: ["primary"] } },
  }
}

/** The OpenAPI response object of one error shape. */
export function errorResponse(shape: ErrorShape): OpenApiJsonObject {
  const retryAfter: OpenApiJsonObject = shape.retryAfter === undefined ? {} : {
    "Retry-After": { description: "Seconds to wait before retrying.", required: shape.retryAfter === "always", schema: { type: "string", pattern: "^\\d+$" } },
  }
  return {
    description: shape.description,
    headers: { ...REQUEST_ID_HEADERS, ...retryAfter },
    content: {
      "application/json": {
        schema: {
          allOf: [
            { $ref: `#/components/schemas/${ERROR_SCHEMA_NAME}` },
            { type: "object", properties: { code: { enum: [...shape.codes].sort() } }, required: ["code"] },
          ],
        },
      },
    },
  }
}
