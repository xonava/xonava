/**
 * Ready-made HTTP routes for webhook endpoint management: one route per action of `createWebhooks().run`, with the route
 * binding, the OpenAPI contract and the handler made from the same table so they cannot disagree. Sessions, scope and CSRF
 * are those of every other write handler; authorization and audit are the operation's.
 */
import { UnauthorizedError, ValidationError } from "@xonava/core/domain"
import type { CompiledRouteBinding, CompiledScopeResolutionPlan } from "@xonava/core/bootstrap"
import { webhookOperationKey, type WebhookAction } from "@xonava/core/webhooks"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { contractSchema as s, type ContractSchemaLike } from "../openapi/contractSchema"
import { defineRouteContract, type RouteContract } from "../openapi/routeContract"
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

interface Route {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly summary: string
  readonly output: ContractSchemaLike
  readonly body?: Readonly<Record<string, ContractSchemaLike>>
  readonly query?: Readonly<Record<string, ContractSchemaLike>>
  readonly status?: 201
}

const range = { from: time, to: time, status: deliveryStatus.optional(), after: id.optional(), limit }

const ROUTES: { readonly [K in WebhookAction]: Route } = {
  "endpoints.create": { method: "POST", path: "/endpoints", summary: "Create a webhook endpoint. The signing secret is returned only here and on rotation.", output: withSecret, body: { url, eventTypes, description: description.optional() }, status: 201 },
  "endpoints.list": { method: "GET", path: "/endpoints", summary: "List webhook endpoints.", output: s.object({ rows: s.array(endpoint), nextCursor }), query: { after: id.optional(), limit } },
  "endpoints.get": { method: "GET", path: "/endpoints/{id}", summary: "Read a webhook endpoint.", output: endpoint },
  "endpoints.update": { method: "PATCH", path: "/endpoints/{id}", summary: "Change the URL, event types or description.", output: endpoint, body: { url: url.optional(), eventTypes: eventTypes.optional(), description: description.optional() } },
  "endpoints.delete": { method: "DELETE", path: "/endpoints/{id}", summary: "Delete a webhook endpoint.", output: s.object({ id, deleted: s.boolean() }) },
  "endpoints.pause": { method: "POST", path: "/endpoints/{id}/pause", summary: "Stop delivering to an endpoint.", output: endpoint },
  "endpoints.resume": { method: "POST", path: "/endpoints/{id}/resume", summary: "Deliver to an endpoint again.", output: endpoint },
  "endpoints.rotate-secret": { method: "POST", path: "/endpoints/{id}/rotate-secret", summary: "Add a signing secret; the previous ones keep signing for the overlap.", output: withSecret, body: { overlapSeconds: s.integer({ minimum: 0, maximum: 7 * 24 * 3600 }).optional() } },
  "endpoints.test": { method: "POST", path: "/endpoints/{id}/test", summary: "Send a test event.", output: delivery },
  "deliveries.list": { method: "GET", path: "/deliveries", summary: "List the deliveries of an endpoint.", output: s.object({ rows: s.array(delivery), nextCursor }), query: { endpointId: id, ...range, from: time.optional(), to: time.optional() } },
  "deliveries.get": { method: "GET", path: "/deliveries/{id}", summary: "Read a delivery and its body.", output: delivery },
  "deliveries.replay": { method: "POST", path: "/deliveries/{id}/replay", summary: "Send a delivery again with the same webhook-id.", output: delivery },
  "deliveries.replay-range": { method: "POST", path: "/deliveries/replay-range", summary: "Send a bounded range of one endpoint's deliveries again.", output: s.object({ replayed: s.integer(), nextCursor }), body: { endpointId: id, ...range } },
}

const actions = Object.keys(ROUTES) as WebhookAction[]
const hasId = (route: Route): boolean => route.path.includes("{id}")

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

/** The OpenAPI contracts, for `generateOpenApiDocument`'s `operations`. */
export function webhookRouteContracts(options: { readonly basePath?: string } = {}): readonly RouteContract[] {
  const base = options.basePath ?? DEFAULT_WEBHOOK_BASE_PATH
  return actions.map((action) => {
    const route = ROUTES[action]
    return defineRouteContract({
      operationId: `webhooks.${action}`, method: route.method, path: `${base}${route.path}`, summary: route.summary, tags: ["webhooks"], routeKey: webhookOperationKey(action),
      ...(hasId(route) ? { params: { id } } : {}),
      ...(route.query === undefined ? {} : { query: route.query }),
      ...(route.body === undefined ? {} : { body: s.object(route.body) }),
      output: route.output,
      ...(route.status === undefined ? {} : { successStatus: route.status }),
      ...(route.method === "GET" ? {} : { idempotency: "forbidden" as const }),
      errors: { 404: ["NOT_FOUND"], 409: ["CONFLICT"] },
    } as never) as RouteContract
  })
}

export interface WebhookHttpHandlersOptions extends FrameworkErrorHandlerOptions {
  readonly webhooks: { run(action: WebhookAction, input: unknown, options: { readonly request: Awaited<ReturnType<typeof resolveEndpointRequestContext>>; readonly signal?: AbortSignal }): Promise<unknown> }
  /** Includes the bindings of {@link webhookRouteBindings}. */
  readonly normalization: FrameworkRequestNormalization
  readonly adapterDeps: Pick<FrameworkAdapterDeps, "assertValidCsrf" | "csrfReadsRequestBody" | "resolveClientIp" | "resolveHttpMetadata">
}

export type WebhookHttpHandlers = { readonly [K in WebhookAction]: (request: Request, params?: { readonly id?: string }) => Promise<Response> }

export function createWebhookHttpHandlers(options: WebhookHttpHandlersOptions): WebhookHttpHandlers {
  const errors = createFrameworkErrorHandler(options)
  const deps = options.adapterDeps
  const handler = (action: WebhookAction) => async (request: Request, params?: { readonly id?: string }): Promise<Response> => {
    const route = ROUTES[action]
    const metadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
    try {
      const pathId = hasId(route) ? params?.id : undefined
      if (hasId(route) && (pathId === undefined || pathId === "")) throw new ValidationError("The route needs an id")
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
      if (route.query !== undefined) {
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
      const result = await options.webhooks.run(action, input, { request: context, signal: request.signal })
      const response = frameworkJson(result, { status: route.status ?? 200 })
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      return response
    } catch (error) {
      return errors(error, metadata)
    }
  }
  return Object.freeze(Object.fromEntries(actions.map((action) => [action, handler(action)]))) as WebhookHttpHandlers
}
