import { MAX_IDEMPOTENCY_KEY_LENGTH } from "../http/idempotency"
import type { OpenApiJson, OpenApiJsonObject } from "./types"

const IF_MATCH_PATTERN = "^(?:\"(0|[1-9]\\d*)\"|(0|[1-9]\\d*))$"

/** The `Idempotency-Key` header of a write. Only an operation whose policy is `required` documents it, and then it is required. */
export function idempotencyParameter(required: boolean): OpenApiJsonObject {
  return {
    name: "Idempotency-Key", in: "header", required,
    description: "Makes the write replay-safe: the same key with the same request returns the first result.",
    schema: { type: "string", minLength: 1, maxLength: MAX_IDEMPOTENCY_KEY_LENGTH },
    ...(required ? { "x-xonava-missing-response": { status: 400, code: "REQUIRED_HEADER_MISSING" } } : {}),
  }
}

/** The `If-Match` header of a versioned write: required. */
export function ifMatchParameter(): OpenApiJsonObject {
  return {
    name: "If-Match", in: "header", required: true,
    description: "The record version the caller read, as a strong entity tag (`\"3\"` or `3`). A stale version is refused with 409.",
    schema: { type: "string", pattern: IF_MATCH_PATTERN },
    "x-xonava-missing-response": { status: 428, code: "PRECONDITION_REQUIRED" },
  }
}

export function jsonContent(schema: OpenApiJsonObject): OpenApiJsonObject {
  return { "application/json": { schema } }
}

/** Path parameters first, then query, then header, each by name: the order never depends on how a route was declared. */
export function sortParameters(parameters: OpenApiJson[]): void {
  const rank = (parameter: OpenApiJson): string => {
    const { in: where, name } = parameter as { in: string; name: string }
    return `${where === "path" ? 0 : where === "query" ? 1 : 2}:${name}`
  }
  parameters.sort((left, right) => (rank(left) < rank(right) ? -1 : 1))
}
