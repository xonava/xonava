/**
 * Ready-made HTTP routes for webhook endpoint management: one route per action of `createWebhooks().run`, with the route
 * binding, the handler and the contract (OpenAPI and typed client) made from one declaration so they cannot disagree. Sessions, scope and CSRF
 * are those of every other write handler; authorization and audit are the operation's.
 */
import type { CompiledRouteBinding, CompiledScopeResolutionPlan } from "@xonava/core/bootstrap"
import { webhookOperationKey, type WebhookAction } from "@xonava/core/webhooks"
import { contractSchema as s } from "../openapi/contractSchema"
import { defineRouteContract } from "../openapi/routeContract"
import { actionRouteBindings, createActionHttpHandlers, type ActionCall, type ActionHttpHandlers, type ActionHttpOptions } from "./actionRoutes"

export const DEFAULT_WEBHOOK_BASE_PATH = "/webhooks"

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

/** The route bindings to add to `normalization.routeBindings`, keyed by operation key. */
export function webhookRouteBindings(options: { readonly scopeResolution: CompiledScopeResolutionPlan; readonly basePath?: string }): Readonly<Record<string, CompiledRouteBinding>> {
  return actionRouteBindings(ROUTES, { ...options, basePath: options.basePath ?? DEFAULT_WEBHOOK_BASE_PATH, authorizationPlanKey: "xonava.webhooks" })
}

export interface WebhookHttpHandlersOptions extends ActionHttpOptions {
  readonly webhooks: { run(action: WebhookAction, input: unknown, options: ActionCall): Promise<unknown> }
}

export type WebhookHttpHandlers = ActionHttpHandlers<WebhookAction>

export function createWebhookHttpHandlers(options: WebhookHttpHandlersOptions): WebhookHttpHandlers {
  return createActionHttpHandlers("webhooks", ROUTES, (action, input, call) => options.webhooks.run(action, input, call), options)
}
