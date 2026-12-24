import type { HttpRequestMetadata } from "./trustedClientIp"
import { createFrameworkErrorHandler, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import { setRequestErrorReporter } from "./requestErrorReporter"
import type { OverloadProtection } from "./overloadProtection"
import type { RunWithin } from "@xonava/core/execution"

export interface HttpHandlerContext {
  params?: Promise<unknown>
}

/** Compatible with createFrameworkWriteHandler and Fetch-native application handlers. */
export type HttpHandler = (request: Request, context?: HttpHandlerContext) => Response | Promise<Response>

/** The public result of CRUD(), including its distinct detail parameter convention. */
export interface HttpCrudHandlers {
  list: (request: Request) => Response | Promise<Response>
  detail: (request: Request, params: Record<string, string>) => Response | Promise<Response>
  create: HttpHandler
  update: HttpHandler
  delete: HttpHandler
}

export interface HttpAdapterOptions extends FrameworkErrorHandlerOptions {
  /** Refuses requests with 503 while the process is saturated, before authentication and before the body is read. */
  overload?: OverloadProtection
  /** Runs each handler inside a scope labelled with its method and route pattern, for an observer such as the query monitor. */
  runWithin?: RunWithin
}

const VERSION_SEGMENT = /^v\d{1,3}$/

/**
 * The route pattern of a path when the framework has none: a segment equal to a path parameter becomes `:name`, and any other segment
 * that looks like an identifier (it holds a digit, or is very long) becomes `:id`, so no record id names a route.
 */
export function routePatternOf(pathname: string, params: Readonly<Record<string, unknown>>): string {
  const named = new Map<string, string>()
  for (const [name, value] of Object.entries(params)) for (const one of Array.isArray(value) ? value : [value]) if (typeof one === "string") named.set(one, name)
  return pathname.split("/").map((segment) => {
    let decoded = segment
    try { decoded = decodeURIComponent(segment) } catch { /* a malformed escape is matched as written */ }
    const name = named.get(decoded) ?? named.get(segment)
    if (name !== undefined) return `:${name}`
    return (/\d/.test(segment) && !VERSION_SEGMENT.test(segment)) || segment.length > 40 ? ":id" : segment
  }).join("/")
}

const metadata = new WeakMap<Request, Readonly<HttpRequestMetadata>>()

/** Supply as adapterDeps.resolveHttpMetadata to use authenticated transport metadata. */
export function resolveAdapterHttpMetadata(request: Request): Readonly<HttpRequestMetadata> | undefined {
  return metadata.get(request)
}

export function setAdapterHttpMetadata(request: Request, value: HttpRequestMetadata): void {
  metadata.set(request, Object.freeze({ ...value }))
}

export async function invokeHttpHandler(handler: HttpHandler, request: Request, params: Record<string, string>, options: HttpAdapterOptions, route?: string): Promise<Response> {
  setRequestErrorReporter(request, options.reportError)
  const within = options.runWithin
  const handle = async () => handler(request, { params: Promise.resolve(params) })
  const run = within === undefined ? handle : () => within({ kind: "http", key: `${request.method} ${route ?? routePatternOf(new URL(request.url).pathname, params)}` }, handle)
  try {
    return await (options.overload ? options.overload.handle(request, run) : run())
  } catch (error) {
    return createFrameworkErrorHandler(options)(error)
  }
}

export function crudHttpRoutes(handlers: HttpCrudHandlers): Array<{ method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; handler: HttpHandler }> {
  return [
    { method: "GET", path: "/", handler: handlers.list },
    { method: "GET", path: "/:id", handler: (request, context) => Promise.resolve(context?.params).then(params => handlers.detail(request, params as Record<string, string>)) },
    { method: "POST", path: "/", handler: handlers.create },
    { method: "PATCH", path: "/:id", handler: handlers.update },
    { method: "DELETE", path: "/:id", handler: handlers.delete },
  ]
}
