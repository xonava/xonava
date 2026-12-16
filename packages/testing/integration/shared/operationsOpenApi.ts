import { z } from "zod"
import { NotFoundError, OptimisticConcurrencyError, PreconditionRequiredError, PublicBusinessError, RequiredHeaderMissingError, UnauthorizedError, ValidationError } from "@xonava/core/domain"
import { contractSchema as s, defineRouteContract } from "../../../adapters/src/openapi/index.js"
import { createFrameworkErrorHandler, frameworkJson, parseJsonBodySafely, parseUniqueQueryParameters, resolveRequestMetadata } from "../../../adapters/src/http/index.js"
import type { OpenApiHarnessOperationFixture } from "../../src/openapi/index.js"

/**
 * Hand-written endpoints behind a plain Fetch handler, declared once with `defineRouteContract`. They stand for the application
 * code `docs/guides/supporting-reads.md` describes: each handler resolves its own session, parses its own input and answers
 * with the framework's error envelope. A variant breaks one promise of the contract, so the behaviour check can be shown to catch it.
 */

export const SESSION_HEADER = "x-test-session"
const ITEM_ID = "00000000-0000-4000-8000-0000000000a1"

const item = s.object({ id: s.uuid(), name: s.string(), version: s.integer({ minimum: 0 }) })

export const getItem = defineRouteContract({
  operationId: "ops.items.get", method: "GET", path: "/items/{id}", params: { id: s.uuid() }, output: item, errors: { 404: ["NOT_FOUND"] },
})
export const searchItems = defineRouteContract({
  operationId: "ops.items.search", method: "GET", path: "/items", query: { q: s.string({ maxLength: 20 }), limit: s.integer({ minimum: 1, maximum: 50 }).optional() },
  output: s.object({ items: s.array(item), truncated: s.boolean() }),
})
export const renameItem = defineRouteContract({
  operationId: "ops.items.rename", method: "PATCH", path: "/items/{id}/name", params: { id: s.uuid() }, body: s.object({ name: s.string({ minLength: 1, maxLength: 50 }) }),
  output: item, errors: { 400: ["NAME_TAKEN"], 404: ["NOT_FOUND"] }, idempotency: "required", versioned: true,
  examples: [{ name: "rename", request: { params: { id: ITEM_ID }, body: { name: "Renamed" } }, response: { id: ITEM_ID, name: "Renamed", version: 2 } }],
})
export const status = defineRouteContract({
  operationId: "ops.status", method: "GET", path: "/status", exposure: "public", output: s.object({ status: s.enum(["ok", "degraded"]) }),
})
export const contracts = { getItem, searchItems, renameItem, status }

/** What a variant changes in the handlers: each is a way a handler can drift from its contract. */
export interface OperationsVariant {
  /** Returns a field the output does not declare. */
  readonly extraOutputField?: boolean
  /** Leaves out a field the output requires. */
  readonly missingOutputField?: boolean
  /** Answers a business error with a code the contract does not declare. */
  readonly undeclaredCode?: boolean
  /** Answers a status the contract does not declare. */
  readonly undeclaredStatus?: boolean
  /** Answers 201 where the contract declares 200. */
  readonly wrongSuccessStatus?: boolean
  /** Does not require `Idempotency-Key`. */
  readonly ignoreIdempotencyKey?: boolean
  /** Does not require `If-Match`. */
  readonly ignoreIfMatch?: boolean
  /** Serves the authenticated read without a session. */
  readonly openRead?: boolean
  /** Requires a session on the route the contract declares public. */
  readonly closedStatus?: boolean
  /** Answers a request without a required query parameter. */
  readonly ignoreRequiredQuery?: boolean
}

export function buildOperationsApp(variant: OperationsVariant = {}) {
  const errorHandler = createFrameworkErrorHandler({ reportError: () => undefined })
  const items = new Map<string, { id: string; name: string; version: number }>([[ITEM_ID, { id: ITEM_ID, name: "First", version: 1 }]])
  const view = (row: { id: string; name: string; version: number }): Record<string, unknown> => ({
    id: row.id,
    ...(variant.missingOutputField ? {} : { name: row.name }),
    version: row.version,
    ...(variant.extraOutputField ? { internalNote: "x" } : {}),
  })
  const authenticate = (request: Request): void => { if (request.headers.get(SESSION_HEADER) !== "ok") throw new UnauthorizedError() }

  async function handle(request: Request): Promise<Response> {
    const metadata = resolveRequestMetadata(request)
    const url = new URL(request.url)
    const reply = <T>(data: T, init: ResponseInit = {}): Response => {
      const response = frameworkJson(data, init)
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      return response
    }
    try {
      const method = request.method
      if (method === "GET" && url.pathname === "/status") {
        if (variant.closedStatus) authenticate(request)
        return reply({ status: "ok" })
      }
      if (method === "GET" && url.pathname === "/items") {
        if (!variant.openRead) authenticate(request)
        const query = parseUniqueQueryParameters(request)
        const parsed = z.object({ q: variant.ignoreRequiredQuery ? z.string().max(20).optional() : z.string().max(20), limit: z.coerce.number().int().min(1).max(50).optional() }).strict().safeParse(query)
        if (!parsed.success) throw new ValidationError("Validation failed")
        const rows = [...items.values()].filter((row) => row.name.toLowerCase().includes((parsed.data.q ?? "").toLowerCase()))
        return reply({ items: rows.slice(0, parsed.data.limit ?? 50).map(view), truncated: false }, variant.wrongSuccessStatus ? { status: 201 } : {})
      }
      const detail = /^\/items\/([^/]+)$/.exec(url.pathname)
      if (method === "GET" && detail !== null) {
        authenticate(request)
        if (!z.string().uuid().safeParse(detail[1]).success) throw new ValidationError("Validation failed")
        const row = items.get(detail[1]!)
        if (row === undefined) throw new NotFoundError()
        return reply(view(row))
      }
      const rename = /^\/items\/([^/]+)\/name$/.exec(url.pathname)
      if (method === "PATCH" && rename !== null) {
        authenticate(request)
        if (!variant.ignoreIdempotencyKey && request.headers.get("Idempotency-Key") === null) throw new RequiredHeaderMissingError("Idempotency-Key")
        if (!variant.ignoreIfMatch && request.headers.get("If-Match") === null) throw new PreconditionRequiredError("If-Match")
        if (!z.string().uuid().safeParse(rename[1]).success) throw new ValidationError("Validation failed")
        const body = await parseJsonBodySafely<{ name: string }>(request, z.object({ name: z.string().min(1).max(50) }).strict())
        const row = items.get(rename[1]!)
        if (row === undefined) throw new NotFoundError()
        const expected = /^"?(\d+)"?$/.exec(request.headers.get("If-Match") ?? "")
        if (expected !== null && Number(expected[1]) !== row.version) throw new OptimisticConcurrencyError()
        if (body!.name === "Taken") throw new PublicBusinessError({ publicCode: "NAME_TAKEN", publicMessage: "That name is taken" })
        if (body!.name === "Reserved" && variant.undeclaredCode) throw new PublicBusinessError({ publicCode: "NAME_RESERVED", publicMessage: "That name is reserved" })
        if (body!.name === "Locked" && variant.undeclaredStatus) return reply({ error: "Locked", code: "LOCKED" }, { status: 423 })
        row.name = body!.name
        row.version += 1
        return reply(view(row), variant.wrongSuccessStatus ? { status: 201 } : {})
      }
      return reply({ error: "Not found", code: "NOT_FOUND" }, { status: 404 })
    } catch (error) {
      return errorHandler(error, metadata)
    }
  }

  const fixtures: Record<string, OpenApiHarnessOperationFixture> = {
    "ops.items.get": { request: () => ({ path: { id: ITEM_ID } }), errors: [{ name: "for an unknown id", request: () => ({ path: { id: "00000000-0000-4000-8000-0000000000ff" } }), status: 404, code: "NOT_FOUND" }] },
    "ops.items.search": { request: () => ({ query: { q: "fi", limit: 5 } }) },
    "ops.items.rename": {
      request: () => ({ path: { id: ITEM_ID }, body: { name: `Name ${String(items.get(ITEM_ID)!.version)}` }, headers: { "If-Match": `"${String(items.get(ITEM_ID)!.version)}"` } }),
      errors: [
        { name: "with a taken name", request: () => ({ path: { id: ITEM_ID }, body: { name: "Taken" }, headers: { "If-Match": `"${String(items.get(ITEM_ID)!.version)}"` } }), status: 400, code: "NAME_TAKEN" },
        { name: "with a stale version", request: () => ({ path: { id: ITEM_ID }, body: { name: "Other" }, headers: { "If-Match": '"999"' } }), status: 409, code: "OPTIMISTIC_CONCURRENCY_FAILED" },
        { name: "for an unknown id", request: () => ({ path: { id: "00000000-0000-4000-8000-0000000000ff" }, body: { name: "Other" }, headers: { "If-Match": '"1"' } }), status: 404, code: "NOT_FOUND" },
        { name: "with an unknown body field", request: () => ({ path: { id: ITEM_ID }, body: { name: "Other", extra: 1 }, headers: { "If-Match": `"${String(items.get(ITEM_ID)!.version)}"` } }), status: 400, code: "VALIDATION_ERROR" },
      ],
    },
    "ops.status": { request: () => ({}) },
  }
  return { fetch: handle, fixtures, authenticatedHeaders: { [SESSION_HEADER]: "ok" }, items }
}
