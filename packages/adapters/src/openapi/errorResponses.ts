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
  /** The entity configures a rate limit for the action. */
  readonly rateLimited: boolean
  /** The read route accepts `bounded-stale`, so it can answer 503 `READ_LAG_EXCEEDED` or `READ_LAG_UNKNOWN`. */
  readonly boundedStale?: boolean
  /** The route is public: there is no session to be missing, so it never answers 401, and it is always rate limited. */
  readonly public?: boolean
}

/**
 * The error statuses a CRUD handler can answer with for one action, each with the public codes it carries. This is the table
 * `docs/spec/openapi.md` states; the OpenAPI behaviour check in `@xonava/testing` holds the handlers to it.
 */
export function errorShapes(context: ErrorContext): readonly ErrorShape[] {
  const { action } = context
  const write = action === "create" || action === "update" || action === "delete"
  const shapes: ErrorShape[] = []
  const badRequestCodes = write
    ? ["BAD_REQUEST", "INVALID_JSON", "VALIDATION_ERROR", ...(context.idempotencyRequired ? ["REQUIRED_HEADER_MISSING"] : [])]
    : ["VALIDATION_ERROR"]
  shapes.push({ name: !write ? "ValidationFailed" : context.idempotencyRequired ? "InvalidRequestKeyRequired" : "InvalidRequest", status: 400, description: "The request is invalid.", codes: badRequestCodes })
  if (context.public !== true) shapes.push({ name: "Unauthorized", status: 401, description: "The caller has no session.", codes: ["UNAUTHORIZED"] })
  shapes.push({ name: "Forbidden", status: 403, description: "The caller may not do this.", codes: ["CAPABILITY_REQUIRED", "FORBIDDEN"] })
  if (action !== "list" && action !== "create") shapes.push({ name: "NotFound", status: 404, description: "The record does not exist in the caller's scope.", codes: ["NOT_FOUND"] })
  if (write) {
    const conflictCodes = action === "create" ? ["CONFLICT"] : ["CONFLICT", "OPTIMISTIC_CONCURRENCY_FAILED"]
    shapes.push({ name: action === "create" ? "Conflict" : "VersionConflict", status: 409, description: "The write conflicts with the stored state or with an earlier use of the Idempotency-Key.", codes: conflictCodes })
    shapes.push({ name: "PayloadTooLarge", status: 413, description: "The request body is too large.", codes: ["REQUEST_BODY_TOO_LARGE"] })
    shapes.push({
      name: action === "delete" ? "BodyNotAccepted" : "UnsupportedMediaType",
      status: 415,
      description: action === "delete" ? "The request has a body, which a delete does not accept." : "The request body is not UTF-8 JSON.",
      codes: [action === "delete" ? "BODY_NOT_ACCEPTED" : "UNSUPPORTED_MEDIA_TYPE"],
    })
  }
  if ((action === "update" || action === "delete") && context.versioned) shapes.push({ name: "PreconditionRequired", status: 428, description: "The If-Match header is required.", codes: ["PRECONDITION_REQUIRED"] })
  if (context.rateLimited) shapes.push({ name: "TooManyRequests", status: 429, description: "The rate limit is exceeded.", codes: ["RATE_LIMIT_EXCEEDED"], retryAfter: "sometimes" })
  shapes.push({ name: "InternalServerError", status: 500, description: "The server failed.", codes: ["INTERNAL_SERVER_ERROR"] })
  shapes.push(context.boundedStale === true && !write
    ? { name: "ReadServiceUnavailable", status: 503, description: "The service is temporarily unavailable, or no replica can prove the requested lag bound right now. Retry after the delay.", codes: ["CANCELLED", "READ_LAG_EXCEEDED", "READ_LAG_UNKNOWN", "SERVICE_UNAVAILABLE"], retryAfter: "always" }
    : { name: "ServiceUnavailable", status: 503, description: "The service is temporarily unavailable.", codes: ["CANCELLED", "SERVICE_UNAVAILABLE"], retryAfter: "always" })
  shapes.push({ name: "GatewayTimeout", status: 504, description: "The operation timed out.", codes: ["TIMEOUT"] })
  return shapes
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
