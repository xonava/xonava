/**
 * Ready-made HTTP routes for webhook endpoint management: one route per action of `createWebhooks().run`, with the route
 * binding, the handler and the contract (OpenAPI and typed client) made from one declaration so they cannot disagree. Sessions, scope and CSRF
 * are those of every other write handler; authorization and audit are the operation's.
 */
import { jobTracing, observeHttpRequest, type HttpObservability } from "./httpTelemetry"
import { UnauthorizedError, ValidationError } from "@xonava/core/domain"
import type { CompiledRouteBinding, CompiledScopeResolutionPlan } from "@xonava/core/bootstrap"
import { webhookOperationKey, type WebhookAction } from "@xonava/core/webhooks"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { contractSchema as s } from "../openapi/contractSchema"
import { defineRouteContract } from "../openapi/routeContract"
import { resolveEndpointRequestContext } from "./customEndpoint"
import { createFrameworkErrorHandler, frameworkJson, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import { parseJsonBodyText, parseUniqueQueryParameters, readRequestBodyText, resolveRequestMetadata } from "./requestBody"

export const DEFAULT_WEBHOOK_BASE_PATH = "/webhooks"
const MAX_BODY_BYTES = 64 * 1024

const id = s.string({ minLength: 1, maxLength: 200 })
const time = s.datetime()
const eventTypes = s.array(s.string({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 100 })
const url = s.string({ minLength: 1, maxLength: 2048 })
const description = s.string({ maxLength: 500 })
const limit = s.integer({ minimum: 1, maximum: 100 }).optional()
const deliveryStatus = s.enum(["pending", "succeeded", "failed", "skipped"])

const endpoint = s.object({
  id, url, description, eventTypes: s.array(s.string()), status: s.enum(["active", "paused", "disabled"]), statusReason: s.string().optional(),
  consecutiveFailures: s.integer(), signingSecrets: s.integer(), createdAt: time, updatedAt: time,
})
const attempt = s.object({ attempt: s.integer(), generation: s.integer(), at: time, durationMs: s.integer(), status: s.integer().optional(), errorClass: s.string().optional() })
const delivery = s.object({
  id, endpointId: id, eventId: s.string(), eventType: s.string(), status: deliveryStatus, attempts: s.integer(), generation: s.integer(), history: s.array(attempt), createdAt: time, updatedAt: time,
  body: s.string().optional(),
})
const withSecret = s.object({ endpoint, secret: s.string() })
const nextCursor = s.string().nullable()

const range = { from: time, to: time, status: deliveryStatus.optional(), after: id.optional(), limit }

/**
 * The route contracts, keyed by action, for `generateOpenApiDocument` (`operations`) and `createOperationClient`. They are
 * the one table the bindings and the handlers below are made from.
 */
export function webhookRouteContracts(options: { readonly basePath?: string } = {}) {
  const base = options.basePath ?? DEFAULT_WEBHOOK_BASE_PATH
  const common = <const A extends WebhookAction>(action: A, summary: string) => ({ operationId: `webhooks.${action}`, summary, tags: ["webhooks"], routeKey: webhookOperationKey(action), errors: { 404: ["NOT_FOUND"], 409: ["CONFLICT"] } } as const)
  const read = (action: WebhookAction, summary: string) => ({ ...common(action, summary), method: "GET" as const })
  const write = (action: WebhookAction, method: "POST" | "PATCH" | "DELETE", summary: string) => ({ ...common(action, summary), method, idempotency: "forbidden" as const })
  const params = { id }
  return Object.freeze({
    "endpoints.create": defineRouteContract({ ...write("endpoints.create", "POST", "Create a webhook endpoint. The signing secret is returned only here and on rotation."), path: `${base}/endpoints`, output: withSecret, body: s.object({ url, eventTypes, description: description.optional() }), successStatus: 201 }),
    "endpoints.list": defineRouteContract({ ...read("endpoints.list", "List webhook endpoints."), path: `${base}/endpoints`, output: s.object({ rows: s.array(endpoint), nextCursor }), query: { after: id.optional(), limit } }),
    "endpoints.get": defineRouteContract({ ...read("endpoints.get", "Read a webhook endpoint."), path: `${base}/endpoints/{id}`, params, output: endpoint }),
    "endpoints.update": defineRouteContract({ ...write("endpoints.update", "PATCH", "Change the URL, event types or description."), path: `${base}/endpoints/{id}`, params, output: endpoint, body: s.object({ url: url.optional(), eventTypes: eventTypes.optional(), description: description.optional() }) }),
    "endpoints.delete": defineRouteContract({ ...write("endpoints.delete", "DELETE", "Delete a webhook endpoint."), path: `${base}/endpoints/{id}`, params, output: s.object({ id, deleted: s.boolean() }) }),
    "endpoints.pause": defineRouteContract({ ...write("endpoints.pause", "POST", "Stop delivering to an endpoint."), path: `${base}/endpoints/{id}/pause`, params, output: endpoint }),
    "endpoints.resume": defineRouteContract({ ...write("endpoints.resume", "POST", "Deliver to an endpoint again."), path: `${base}/endpoints/{id}/resume`, params, output: endpoint }),
    "endpoints.rotate-secret": defineRouteContract({ ...write("endpoints.rotate-secret", "POST", "Add a signing secret; the previous ones keep signing for the overlap."), path: `${base}/endpoints/{id}/rotate-secret`, params, output: withSecret, body: s.object({ overlapSeconds: s.integer({ minimum: 0, maximum: 7 * 24 * 3600 }).optional() }) }),
    "endpoints.test": defineRouteContract({ ...write("endpoints.test", "POST", "Send a test event."), path: `${base}/endpoints/{id}/test`, params, output: delivery }),
    "deliveries.list": defineRouteContract({ ...read("deliveries.list", "List the deliveries of an endpoint."), path: `${base}/deliveries`, output: s.object({ rows: s.array(delivery), nextCursor }), query: { endpointId: id, ...range, from: time.optional(), to: time.optional() } }),
    "deliveries.get": defineRouteContract({ ...read("deliveries.get", "Read a delivery and its body."), path: `${base}/deliveries/{id}`, params, output: delivery }),
    "deliveries.replay": defineRouteContract({ ...write("deliveries.replay", "POST", "Send a delivery again with the same webhook-id."), path: `${base}/deliveries/{id}/replay`, params, output: delivery }),
    "deliveries.replay-range": defineRouteContract({ ...write("deliveries.replay-range", "POST", "Send a bounded range of one endpoint's deliveries again."), path: `${base}/deliveries/replay-range`, output: s.object({ replayed: s.integer(), nextCursor }), body: s.object({ endpointId: id, ...range }) }),
  } satisfies Record<WebhookAction, unknown>)
}

const ROUTES = webhookRouteContracts({ basePath: "" })
const actions = Object.keys(ROUTES) as WebhookAction[]
const hasId = (action: WebhookAction): boolean => Object.hasOwn(ROUTES[action].params, "id")

/** The route bindings to add to `normalization.routeBindings`, keyed by operation key. */
export function webhookRouteBindings(options: { readonly scopeResolution: CompiledScopeResolutionPlan; readonly basePath?: string }): Readonly<Record<string, CompiledRouteBinding>> {
  const base = options.basePath ?? DEFAULT_WEBHOOK_BASE_PATH
  return Object.freeze(Object.fromEntries(actions.map((action) => {
    const route = ROUTES[action]
    const key = webhookOperationKey(action)
    return [key, Object.freeze({
      routeKey: key, definitionVersion: 1, transport: "http" as const, method: route.method, pathTemplate: `${base}${route.path}`.replace("{id}", ":id"),
      exposure: "authenticated" as const, operationKey: key, scopeResolution: options.scopeResolution, anonymousPrincipal: { allowed: false as const },
      inputPolicy: Object.freeze({}), outputPolicy: Object.freeze({}), mutation: { allowed: route.method !== "GET" }, authorizationPlanKey: "xonava.webhooks",
    }) as CompiledRouteBinding]
  })))
}

export interface WebhookHttpHandlersOptions extends FrameworkErrorHandlerOptions {
  readonly webhooks: { run(action: WebhookAction, input: unknown, options: { readonly request: Awaited<ReturnType<typeof resolveEndpointRequestContext>>; readonly signal?: AbortSignal }): Promise<unknown> }
  /** Includes the bindings of {@link webhookRouteBindings}. */
  readonly normalization: FrameworkRequestNormalization
  readonly adapterDeps: Pick<FrameworkAdapterDeps, "assertValidCsrf" | "csrfReadsRequestBody" | "resolveClientIp" | "resolveHttpMetadata" | keyof HttpObservability>
}

export type WebhookHttpHandlers = { readonly [K in WebhookAction]: (request: Request, params?: { readonly id?: string }) => Promise<Response> }

export function createWebhookHttpHandlers(options: WebhookHttpHandlersOptions): WebhookHttpHandlers {
  const errors = createFrameworkErrorHandler(options)
  const deps = options.adapterDeps
  const handler = (action: WebhookAction) => (request: Request, params?: { readonly id?: string }): Promise<Response> => observeHttpRequest(deps, request, `webhooks.${action}`, async (span) => {
    const route = ROUTES[action]
    const metadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
    try {
      const pathId = hasId(action) ? params?.id : undefined
      if (hasId(action) && (pathId === undefined || pathId === "")) throw new ValidationError("The route needs an id")
      const context = await resolveEndpointRequestContext({
        request, routeKey: webhookOperationKey(action), normalization: options.normalization, requestMetadata: metadata,
        ...(pathId === undefined ? {} : { pathParameters: { id: pathId } }),
      })
      let body = ""
      if (route.method !== "GET") {
        if (route.body !== undefined || deps.csrfReadsRequestBody === true) body = await readRequestBodyText(request, MAX_BODY_BYTES)
        await deps.assertValidCsrf(request)
      }
      if (context.identity.actor.kind === "anonymous") throw new UnauthorizedError()
      // The operation validates every field; here only the shape of where they arrive is decided.
      let input: Record<string, unknown> = {}
      if (Object.keys(route.query).length > 0) {
        input = parseUniqueQueryParameters(request)
        if (typeof input.limit === "string" && /^\d{1,4}$/.test(input.limit)) input.limit = Number(input.limit)
      } else if (route.body !== undefined && body !== "") {
        const parsed = await parseJsonBodyText(request, body, { parseAsync: async (value: unknown) => value } as never)
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ValidationError("The body must be a JSON object")
        input = parsed as Record<string, unknown>
      }
      if (pathId !== undefined) {
        if (Object.hasOwn(input, "id")) throw new ValidationError("Unknown field: id")
        input = { ...input, id: pathId }
      }
      const result = await options.webhooks.run(action, input, { request: context, signal: request.signal, ...jobTracing(deps, span) })
      const response = frameworkJson(result, { status: route.successStatus })
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      return response
    } catch (error) {
      return errors(error, metadata)
    }
  })
  return Object.freeze(Object.fromEntries(actions.map((action) => [action, handler(action)]))) as WebhookHttpHandlers
}
