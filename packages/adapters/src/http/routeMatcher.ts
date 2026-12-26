import { ValidationError } from "@xonava/core/domain"
import type { HttpHandler } from "./frameworkAdapter"
import { frameworkErrorResponse } from "./requestErrorReporter"
import type { FrameworkResponseMetadata } from "./handleFrameworkCoreError"
import { forMethod, methodNotAllowed, pathNotFound } from "./routeResponses"

export interface MatchedRoute {
  readonly method: string
  /** The path with `:name` for each parameter. */
  readonly path: string
  readonly handler: HttpHandler
}

interface Node {
  readonly literals: Map<string, Node>
  parameter?: Node
  readonly routes: Map<string, { readonly handler: HttpHandler; readonly names: readonly string[] }>
}

const node = (): Node => ({ literals: new Map(), routes: new Map() })
const isParameter = (segment: string): boolean => segment.startsWith(":")

/** The path with its parameter names removed: two routes with one shape and one method answer the same requests. */
export const routeShape = ({ method, path }: Pick<MatchedRoute, "method" | "path">): string => `${method} ${path.split("/").map((segment) => isParameter(segment) ? ":" : segment).join("/")}`

/** Every place of the table a path reaches, the most literal first. */
function* reached(at: Node, segments: readonly string[], values: readonly string[] = []): Generator<{ readonly routes: Node["routes"]; readonly values: readonly string[] }> {
  const [segment, ...rest] = segments
  if (segment === undefined) {
    if (at.routes.size > 0) yield { routes: at.routes, values }
    return
  }
  const literal = at.literals.get(segment)
  if (literal) yield* reached(literal, rest, values)
  if (at.parameter && segment !== "") yield* reached(at.parameter, rest, [...values, segment])
}

/**
 * Finds the handler of a request by its method and path. A literal segment is chosen before a parameter: `/tasks/open` before
 * `/tasks/:id`. A path nobody serves answers 404, a method nobody serves there 405 with `Allow`, and HEAD is answered as GET.
 */
export function createRouteMatcher(routes: readonly MatchedRoute[], metadataOf: (request: Request) => FrameworkResponseMetadata): (request: Request) => Promise<Response> {
  const root = node()
  for (const { method, path, handler } of routes) {
    const segments = path.split("/").slice(1)
    let at = root
    for (const segment of segments) {
      if (isParameter(segment)) at = at.parameter ??= node()
      else {
        if (!at.literals.has(segment)) at.literals.set(segment, node())
        at = at.literals.get(segment)!
      }
    }
    at.routes.set(method, { handler, names: segments.filter(isParameter).map((segment) => segment.slice(1)) })
  }
  return async (request) => {
    const method = request.method === "HEAD" ? "GET" : request.method
    const allowed: string[] = []
    for (const { routes: here, values } of reached(root, new URL(request.url).pathname.split("/").slice(1))) {
      const route = here.get(method)
      if (!route) { allowed.push(...here.keys()); continue }
      let params: Record<string, string>
      try {
        params = Object.fromEntries(route.names.map((name, index) => [name, decodeURIComponent(values[index]!)]))
      } catch {
        return frameworkErrorResponse(new ValidationError("The path has a malformed escape"), request, metadataOf(request))
      }
      return forMethod(request, await route.handler(request, { params: Promise.resolve(params) }))
    }
    return forMethod(request, allowed.length > 0 ? methodNotAllowed(allowed, metadataOf(request)) : pathNotFound(request, metadataOf(request)))
  }
}
