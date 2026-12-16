import type { HttpRequestMetadata } from "../http/trustedClientIp"
import { createFrameworkErrorHandler, frameworkJson } from "../http/handleFrameworkCoreError"
import { createApiDocsHandlers, type ApiDocsOptions } from "../http/apiDocs"
import { crudHttpRoutes, invokeHttpHandler, setAdapterHttpMetadata, type HttpAdapterOptions, type HttpCrudHandlers, type HttpHandler } from "../http/frameworkAdapter"

/** Structural match for the second argument Next.js 15+ passes to App Router route handlers. */
export interface NextRouteContext {
  params: Promise<Record<string, string | string[]>>
}

export type NextRouteHandler = (request: Request, context?: NextRouteContext) => Promise<Response>

export interface NextAdapterOptions extends HttpAdapterOptions {
  /** Use authenticated runtime connection information, never forwarded headers alone. */
  resolveHttpMetadata?: (request: Request) => HttpRequestMetadata
}

export interface NextCrudOptions extends NextAdapterOptions {
  /** Name of the dynamic segment in app/.../[id]/route.ts. Defaults to "id". */
  idParam?: string
}

export interface NextCrudRoutes {
  collection: { GET: NextRouteHandler; POST: NextRouteHandler }
  item: { GET: NextRouteHandler; PATCH: NextRouteHandler; DELETE: NextRouteHandler }
}

/** Catch-all (array) parameters are not forwarded: handlers receive string parameters only. */
export function createNextRouteHandler(handler: HttpHandler, options: NextAdapterOptions = {}): NextRouteHandler {
  return async (request, context) => {
    try {
      if (options.resolveHttpMetadata) setAdapterHttpMetadata(request, options.resolveHttpMetadata(request))
      const resolved = (await context?.params) ?? {}
      const params: Record<string, string> = {}
      for (const [key, value] of Object.entries(resolved)) if (typeof value === "string") params[key] = value
      return await invokeHttpHandler(handler, request, params, options)
    } catch (error) {
      return createFrameworkErrorHandler(options)(error)
    }
  }
}

/**
 * app/projects/route.ts: export const { GET, POST } = routes.collection
 * app/projects/[id]/route.ts: export const { GET, PATCH, DELETE } = routes.item
 */
export function createNextCrudRoutes(handlers: HttpCrudHandlers, options: NextCrudOptions = {}): NextCrudRoutes {
  const idParam = options.idParam ?? "id"
  const notFound = () => frameworkJson({ error: "Not found", code: "NOT_FOUND" }, { status: 404 })
  const collection: Record<string, NextRouteHandler> = {}
  const item: Record<string, NextRouteHandler> = {}
  for (const route of crudHttpRoutes(handlers)) {
    const handle = createNextRouteHandler(route.handler, options)
    if (route.path === "/") { collection[route.method] = handle; continue }
    item[route.method] = async (request, context) => {
      let id: string | string[] | undefined
      try { id = (await context?.params)?.[idParam] }
      catch (error) { return createFrameworkErrorHandler(options)(error) }
      if (typeof id !== "string" || id === "") return notFound()
      return handle(request, { params: Promise.resolve({ id }) })
    }
  }
  return {
    collection: { GET: collection.GET!, POST: collection.POST! },
    item: { GET: item.GET!, PATCH: item.PATCH!, DELETE: item.DELETE! },
  }
}

export interface NextApiDocsRoutes {
  page: { GET: NextRouteHandler }
  json: { GET: NextRouteHandler }
}

/**
 * Serves the OpenAPI document and a docs page. Off unless the route files exist and export these handlers.
 * app/docs/route.ts: export const { GET } = docs.page. app/docs/openapi.json/route.ts: export const { GET } = docs.json.
 * `access` is required: `{ authenticate }` (the API's own check) or `{ public: true }`.
 */
export function createNextApiDocsRoutes(options: ApiDocsOptions & NextAdapterOptions): NextApiDocsRoutes {
  const handlers = createApiDocsHandlers(options)
  return { page: { GET: createNextRouteHandler(handlers.page, options) }, json: { GET: createNextRouteHandler(handlers.json, options) } }
}
