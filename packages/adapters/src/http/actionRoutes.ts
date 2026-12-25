/**
 * HTTP routes for a framework service whose actions all run through one `run(action, input, { request })`: the bindings and
 * the handlers, made from the table of route contracts. Sessions, scope and CSRF are those of every other write handler.
 */
import { UnauthorizedError, ValidationError } from "@xonava/core/domain"
import type { CompiledRouteBinding, CompiledScopeResolutionPlan } from "@xonava/core/bootstrap"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { jobTracing, observeHttpRequest, type HttpObservability } from "./httpTelemetry"
import { resolveEndpointRequestContext } from "./customEndpoint"
import { createFrameworkErrorHandler, frameworkJson, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import { parseJsonBodyText, parseUniqueQueryParameters, readRequestBodyText, resolveRequestMetadata } from "./requestBody"

const MAX_BODY_BYTES = 64 * 1024

/** What the handlers read of a contract that `defineRouteContract` made with an empty base path. */
export interface ActionRoute {
  /** The operation key. Every table passed here sets it. */
  readonly routeKey?: string | undefined
  readonly method: string
  readonly path: string
  readonly params: object
  readonly query: object
  readonly body?: unknown
  readonly successStatus: number
}
type ActionRoutes<A extends string> = Readonly<Record<A, ActionRoute>>

const hasId = (route: ActionRoute): boolean => Object.hasOwn(route.params, "id")

export function actionRouteBindings<A extends string>(routes: ActionRoutes<A>, options: { readonly scopeResolution: CompiledScopeResolutionPlan; readonly basePath: string; readonly authorizationPlanKey: string }): Readonly<Record<string, CompiledRouteBinding>> {
  return Object.freeze(Object.fromEntries((Object.values(routes) as ActionRoute[]).map((route) => {
    const key = route.routeKey!
    return [key, Object.freeze({
      routeKey: key, definitionVersion: 1, transport: "http" as const, method: route.method, pathTemplate: `${options.basePath}${route.path}`.replace("{id}", ":id"),
      exposure: "authenticated" as const, operationKey: key, scopeResolution: options.scopeResolution, anonymousPrincipal: { allowed: false as const },
      inputPolicy: Object.freeze({}), outputPolicy: Object.freeze({}), mutation: { allowed: route.method !== "GET" }, authorizationPlanKey: options.authorizationPlanKey,
    }) as CompiledRouteBinding]
  })))
}

export interface ActionCall {
  readonly request: Awaited<ReturnType<typeof resolveEndpointRequestContext>>
  readonly signal?: AbortSignal
}

export interface ActionHttpOptions extends FrameworkErrorHandlerOptions {
  /** Includes the route bindings of these handlers. */
  readonly normalization: FrameworkRequestNormalization
  readonly adapterDeps: Pick<FrameworkAdapterDeps, "assertValidCsrf" | "csrfReadsRequestBody" | "resolveClientIp" | "resolveHttpMetadata" | keyof HttpObservability>
}

export type ActionHttpHandlers<A extends string> = { readonly [K in A]: (request: Request, params?: { readonly id?: string }) => Promise<Response> }

/** A query parameter is text; the service wants numbers and booleans. Anything else is left for the service to refuse. */
function typedQuery(query: Record<string, unknown>): Record<string, unknown> {
  const input = { ...query }
  if (typeof input.limit === "string" && /^\d{1,4}$/.test(input.limit)) input.limit = Number(input.limit)
  for (const name of ["unread", "archived"]) if (input[name] === "true" || input[name] === "false") input[name] = input[name] === "true"
  return input
}

export function createActionHttpHandlers<A extends string>(name: string, routes: ActionRoutes<A>, run: (action: A, input: unknown, call: ActionCall) => Promise<unknown>, options: ActionHttpOptions): ActionHttpHandlers<A> {
  const errors = createFrameworkErrorHandler(options)
  const deps = options.adapterDeps
  const handler = (action: A, route: ActionRoute) => (request: Request, params?: { readonly id?: string }): Promise<Response> => observeHttpRequest(deps, request, `${name}.${action}`, async (span) => {
    const metadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
    try {
      const pathId = hasId(route) ? params?.id : undefined
      if (hasId(route) && (pathId === undefined || pathId === "")) throw new ValidationError("The route needs an id")
      const context = await resolveEndpointRequestContext({
        request, routeKey: route.routeKey!, normalization: options.normalization, requestMetadata: metadata,
        ...(pathId === undefined ? {} : { pathParameters: { id: pathId } }),
      })
      let body = ""
      if (route.method !== "GET") {
        if (route.body !== undefined || deps.csrfReadsRequestBody === true) body = await readRequestBodyText(request, MAX_BODY_BYTES)
        await deps.assertValidCsrf(request)
      }
      if (context.identity.actor.kind === "anonymous") throw new UnauthorizedError()
      // The service validates every field; here only the shape of where they arrive is decided.
      let input: Record<string, unknown> = {}
      if (Object.keys(route.query).length > 0) input = typedQuery(parseUniqueQueryParameters(request))
      else if (route.body !== undefined && body !== "") {
        const parsed = await parseJsonBodyText(request, body, { parseAsync: async (value: unknown) => value } as never)
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ValidationError("The body must be a JSON object")
        input = parsed as Record<string, unknown>
      }
      if (pathId !== undefined) {
        if (Object.hasOwn(input, "id")) throw new ValidationError("Unknown field: id")
        input = { ...input, id: pathId }
      }
      const result = await run(action, input, { request: context, signal: request.signal, ...jobTracing(deps, span) })
      const response = frameworkJson(result, { status: route.successStatus })
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      return response
    } catch (error) {
      return errors(error, metadata)
    }
  })
  return Object.freeze(Object.fromEntries((Object.entries(routes) as [A, ActionRoute][]).map(([action, route]) => [action, handler(action, route)]))) as ActionHttpHandlers<A>
}
