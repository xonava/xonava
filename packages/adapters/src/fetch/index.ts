import type { HttpRequestMetadata } from "../http/trustedClientIp"
import { createFrameworkErrorHandler, frameworkJson } from "../http/handleFrameworkCoreError"
import { API_DOCS_JSON_PATH, createApiDocsHandlers, type ApiDocsOptions } from "../http/apiDocs"
import { crudHttpRoutes, invokeHttpHandler, setAdapterHttpMetadata, type HttpAdapterOptions, type HttpCrudHandlers, type HttpHandler } from "../http/frameworkAdapter"

export interface FetchAdapterOptions extends HttpAdapterOptions {
  /** Use authenticated runtime connection information, never forwarded headers alone. */
  resolveHttpMetadata?: (request: Request) => HttpRequestMetadata
}

export type FetchHandler = (request: Request, params?: Record<string, string>) => Promise<Response>

export function createFetchHandler(handler: HttpHandler, options: FetchAdapterOptions = {}): FetchHandler {
  return fetchHandler(handler, options)
}

function fetchHandler(handler: HttpHandler, options: FetchAdapterOptions, route?: string): FetchHandler {
  return async (request, params = {}) => {
    try {
      if (options.resolveHttpMetadata) setAdapterHttpMetadata(request, options.resolveHttpMetadata(request))
      return await invokeHttpHandler(handler, request, params, options, route)
    } catch (error) {
      return createFrameworkErrorHandler(options)(error)
    }
  }
}

interface MountRoutes {
  collection: Map<string, FetchHandler>
  item: Map<string, FetchHandler>
}

function assertMountPath(mount: string): void {
  if (!mount.startsWith("/")) throw new TypeError(`Fetch CRUD mount "${mount}" must start with "/"`)
  if (mount.endsWith("/")) throw new TypeError(`Fetch CRUD mount "${mount}" must not end with "/"`)
  if (mount.includes("//")) throw new TypeError(`Fetch CRUD mount "${mount}" must not contain "//"`)
  if (mount.includes("?") || mount.includes("#")) throw new TypeError(`Fetch CRUD mount "${mount}" must not contain "?" or "#"`)
}

function allowedMethods(routes: Map<string, FetchHandler>): string {
  const methods = [...routes.keys()]
  return (routes.has("GET") ? ["GET", "HEAD", ...methods.filter(method => method !== "GET")] : methods).join(", ")
}

function methodNotAllowed(routes: Map<string, FetchHandler>): Response {
  return frameworkJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, { status: 405, headers: { Allow: allowedMethods(routes) } })
}

/** HEAD runs the GET handler and drops the body, as the Hono, Express and Next.js bindings do. */
async function dispatch(routes: Map<string, FetchHandler>, request: Request, params?: Record<string, string>): Promise<Response> {
  const handler = routes.get(request.method === "HEAD" ? "GET" : request.method)
  if (!handler) return methodNotAllowed(routes)
  const response = await handler(request, params)
  if (request.method !== "HEAD") return response
  await response.body?.cancel()
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Mount with createFetchCrudRouter({ "/people": handlers }) inside Bun.serve, Deno.serve or a Workers fetch handler. */
export function createFetchCrudRouter(resources: Readonly<Record<string, HttpCrudHandlers>>, options: FetchAdapterOptions = {}): (request: Request) => Promise<Response> {
  const mounts = Object.keys(resources)
  for (const mount of mounts) assertMountPath(mount)
  for (const mount of mounts) {
    const nested = mounts.find(other => other.startsWith(`${mount}/`))
    if (nested !== undefined) throw new TypeError(`Fetch CRUD mount "${mount}" must not be a path prefix of "${nested}"`)
  }
  const table = new Map<string, MountRoutes>()
  for (const mount of mounts) {
    const routes: MountRoutes = { collection: new Map(), item: new Map() }
    for (const route of crudHttpRoutes(resources[mount]!)) {
      (route.path === "/" ? routes.collection : routes.item).set(route.method, fetchHandler(route.handler, options, route.path === "/" ? mount : `${mount}${route.path}`))
    }
    table.set(mount, routes)
  }
  const notFound = () => frameworkJson({ error: "Not found", code: "NOT_FOUND" }, { status: 404 })
  return async request => {
    const pathname = new URL(request.url).pathname
    for (const [mount, routes] of table) {
      if (pathname !== mount && !pathname.startsWith(`${mount}/`)) continue
      const rest = pathname.slice(mount.length + 1)
      if (rest === "") return dispatch(routes.collection, request)
      if (rest.includes("/")) return notFound()
      if (!routes.item.has(request.method === "HEAD" ? "GET" : request.method)) return methodNotAllowed(routes.item)
      let id: string
      try { id = decodeURIComponent(rest) }
      catch { return frameworkJson({ error: "Bad request", code: "BAD_REQUEST" }, { status: 400 }) }
      return dispatch(routes.item, request, { id })
    }
    return notFound()
  }
}

export interface FetchApiDocsOptions extends ApiDocsOptions, FetchAdapterOptions {
  /** Where the docs are mounted. Defaults to "/docs": the page is served there and the document at "<mount>/openapi.json". */
  mount?: string
}

/**
 * Serves the OpenAPI document and a docs page. Off unless the application routes requests to it; it answers 404 for every other path.
 * `access` is required: `{ authenticate }` (the API's own check) or `{ public: true }`.
 */
export function createFetchApiDocsHandler(options: FetchApiDocsOptions): (request: Request) => Promise<Response> {
  const mount = options.mount ?? "/docs"
  assertMountPath(mount)
  const handlers = createApiDocsHandlers(options)
  const page = createFetchHandler(handlers.page, options)
  const json = createFetchHandler(handlers.json, options)
  return async request => {
    const pathname = new URL(request.url).pathname
    if (pathname === mount || pathname === `${mount}/`) return page(request)
    if (pathname === `${mount}${API_DOCS_JSON_PATH}`) return json(request)
    return frameworkJson({ error: "Not found", code: "NOT_FOUND" }, { status: 404 })
  }
}
