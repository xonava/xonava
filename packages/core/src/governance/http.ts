import { ForbiddenError, NotFoundError, ConflictError, ValidationError } from "../domain"
import type { GovernanceCaller, GovernanceManagement } from "./management"

export interface GovernanceHttpOptions {
  /** The authenticated caller of a request, or `null` (401). Never read the tenant from the request's body or query. */
  caller(request: Request): GovernanceCaller | null | Promise<GovernanceCaller | null>
  /** Path the routes are mounted under. Default `/governance`. */
  readonly basePath?: string
}

const MAX_BODY = 16_384

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (text.length > MAX_BODY) throw new ValidationError("Request body is too large")
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ValidationError("Request body must be a JSON object")
    return parsed as Record<string, unknown>
  } catch {
    throw new ValidationError("Request body must be a JSON object")
  }
}

const ROUTES = [
  { method: "GET", path: "/holds", summary: "List active legal holds", call: (m: GovernanceManagement, c: GovernanceCaller) => m.listHolds(c) },
  { method: "POST", path: "/holds", summary: "Place a legal hold", call: async (m: GovernanceManagement, c: GovernanceCaller, r: Request) => m.placeHold(c, await body(r) as never) },
  { method: "POST", path: "/holds/{id}/release", summary: "Release a legal hold", call: async (m: GovernanceManagement, c: GovernanceCaller, r: Request, id: string) => m.releaseHold(c, { id, reason: (await body(r)).reason as string }) },
  { method: "POST", path: "/exports", summary: "Request a subject export", call: async (m: GovernanceManagement, c: GovernanceCaller, r: Request) => m.requestExport(c, await body(r) as never) },
  { method: "POST", path: "/erasures", summary: "Request a subject erasure", call: async (m: GovernanceManagement, c: GovernanceCaller, r: Request) => m.requestErasure(c, await body(r) as never) },
  { method: "GET", path: "/requests/{id}", summary: "Read an export or erasure request", call: (m: GovernanceManagement, c: GovernanceCaller, _r: Request, id: string) => m.getRequest(c, id) },
] as const

/** One Fetch handler for every governance route. */
export function createGovernanceHttpHandler(management: GovernanceManagement, options: GovernanceHttpOptions): (request: Request) => Promise<Response> {
  const base = options.basePath ?? "/governance"
  const routes = ROUTES.map((route) => ({ ...route, pattern: new RegExp(`^${base}${route.path.replace("{id}", "([^/]+)")}$`) }))
  return async (request) => {
    const path = new URL(request.url).pathname
    const route = routes.find((candidate) => candidate.method === request.method && candidate.pattern.test(path))
    if (route === undefined) return json(404, { error: "Not found" })
    try {
      const caller = await options.caller(request)
      if (caller === null) return json(401, { error: "Authentication required" })
      const id = decodeURIComponent(route.pattern.exec(path)![1] ?? "")
      return json(200, await route.call(management, caller, request, id))
    } catch (error) {
      if (error instanceof ForbiddenError) return json(403, { error: error.message })
      if (error instanceof NotFoundError) return json(404, { error: error.message })
      if (error instanceof ConflictError) return json(409, { error: error.message })
      if (error instanceof ValidationError) return json(400, { error: error.message })
      return json(500, { error: "Internal error" })
    }
  }
}

/** OpenAPI paths of the same routes, to merge into an application's document. */
export function governanceOpenApiPaths(basePath = "/governance"): Record<string, Record<string, unknown>> {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const route of ROUTES) {
    (paths[`${basePath}${route.path}`] ??= {})[route.method.toLowerCase()] = {
      summary: route.summary,
      ...(route.path.includes("{id}") ? { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] } : {}),
      ...(route.method === "POST" ? { requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } } } : {}),
      responses: { "200": { description: "OK" }, "400": { description: "Invalid request" }, "401": { description: "Unauthenticated" }, "403": { description: "Forbidden" }, "404": { description: "Not found" } },
    }
  }
  return paths
}
