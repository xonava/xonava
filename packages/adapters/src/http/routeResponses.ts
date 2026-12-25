import { NotFoundError } from "@xonava/core/domain"
import { frameworkJson, type FrameworkResponseMetadata } from "./handleFrameworkCoreError"
import { frameworkErrorResponse } from "./requestErrorReporter"

/** The `Allow` header of a path: HEAD is answered wherever GET is. */
function allowHeader(methods: Iterable<string>): string {
  return [...new Set([...methods].flatMap((method) => method === "GET" ? ["GET", "HEAD"] : [method]))].join(", ")
}

export function methodNotAllowed(methods: Iterable<string>, metadata?: FrameworkResponseMetadata): Response {
  return frameworkJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, {
    status: 405,
    headers: { Allow: allowHeader(methods), ...(metadata ? { "x-request-id": metadata.requestId, "x-correlation-id": metadata.correlationId } : {}) },
  })
}

/** The answer for a path nobody serves. It is the answer of a route whose flag is off, so the two cannot be told apart. */
export function pathNotFound(request: Request, metadata?: FrameworkResponseMetadata): Response {
  return frameworkErrorResponse(new NotFoundError("Not found"), request, metadata)
}

/** HEAD is answered as GET, without the body. */
export async function forMethod(request: Request, response: Response): Promise<Response> {
  if (request.method !== "HEAD") return response
  await response.body?.cancel()
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
}
