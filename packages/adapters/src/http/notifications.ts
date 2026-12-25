/**
 * Ready-made HTTP routes for a person's own notifications: one route per action of `createNotifications().run`, with the
 * binding, the handler and the contract (OpenAPI and typed client) made from one declaration. The recipient is the subject of the
 * session and is never an input.
 */
import type { CompiledRouteBinding, CompiledScopeResolutionPlan } from "@xonava/core/bootstrap"
import { notificationOperationKey, type NotificationAction } from "@xonava/core/notifications"
import { contractSchema as s } from "../openapi/contractSchema"
import { defineRouteContract } from "../openapi/routeContract"
import { actionRouteBindings, createActionHttpHandlers, type ActionCall, type ActionHttpHandlers, type ActionHttpOptions } from "./actionRoutes"

export const DEFAULT_NOTIFICATION_BASE_PATH = "/notifications"

const id = s.string({ minLength: 1, maxLength: 64 })
const time = s.datetime()
const type = s.string({ minLength: 1, maxLength: 100 })
const channel = s.string({ minLength: 1, maxLength: 50 })

const notification = s.object({
  id, type, version: s.integer(), payload: s.json().nullable(), subject: s.object({ type: s.string(), id: s.string() }).optional(),
  createdAt: time, read: s.boolean(), readAt: time.nullable(), archived: s.boolean(),
})
const preference = s.object({ type, channel, enabled: s.boolean(), mandatory: s.boolean() })

/** The route contracts, keyed by action, for `generateOpenApiDocument` (`operations`) and `createOperationClient`. */
export function notificationRouteContracts(options: { readonly basePath?: string } = {}) {
  const base = options.basePath ?? DEFAULT_NOTIFICATION_BASE_PATH
  const common = <const A extends NotificationAction>(action: A, summary: string) => ({ operationId: `notifications.${action}`, summary, tags: ["notifications"], routeKey: notificationOperationKey(action), errors: { 404: ["NOT_FOUND"] } } as const)
  const read = (action: NotificationAction, summary: string) => ({ ...common(action, summary), method: "GET" as const })
  // Every write is idempotent by itself, so none takes an Idempotency-Key.
  const write = (action: NotificationAction, method: "POST" | "PUT", summary: string) => ({ ...common(action, summary), method, idempotency: "forbidden" as const })
  const params = { id }
  return Object.freeze({
    "list": defineRouteContract({ ...read("list", "List your notifications, newest first."), path: base, output: s.object({ rows: s.array(notification), nextCursor: s.string().nullable() }), query: { unread: s.boolean().optional(), archived: s.boolean().optional(), after: id.optional(), limit: s.integer({ minimum: 1, maximum: 100 }).optional() } }),
    "unread-count": defineRouteContract({ ...read("unread-count", "Count your unread notifications, up to a limit."), path: `${base}/unread-count`, output: s.object({ count: s.integer(), more: s.boolean() }) }),
    "read": defineRouteContract({ ...write("read", "POST", "Mark one notification read."), path: `${base}/{id}/read`, params, output: s.object({ id }) }),
    "read-all": defineRouteContract({ ...write("read-all", "POST", "Mark every notification up to the given one read. Later ones stay unread."), path: `${base}/read-all`, output: s.object({ marked: s.integer(), complete: s.boolean() }), body: s.object({ upTo: id }) }),
    "archive": defineRouteContract({ ...write("archive", "POST", "Move one notification out of the inbox."), path: `${base}/{id}/archive`, params, output: s.object({ id }) }),
    "preferences.list": defineRouteContract({ ...read("preferences.list", "List which types reach you on which channel."), path: `${base}/preferences`, output: s.object({ rows: s.array(preference) }) }),
    "preferences.set": defineRouteContract({ ...write("preferences.set", "PUT", "Switch one type on or off for one channel."), path: `${base}/preferences`, output: preference, body: s.object({ type, channel, enabled: s.boolean() }) }),
  } satisfies Record<NotificationAction, unknown>)
}

const ROUTES = notificationRouteContracts()

/** The route bindings to add to `normalization.routeBindings`, keyed by operation key. */
export function notificationRouteBindings(options: { readonly scopeResolution: CompiledScopeResolutionPlan; readonly basePath?: string }): Readonly<Record<string, CompiledRouteBinding>> {
  return actionRouteBindings(notificationRouteContracts(options), { scopeResolution: options.scopeResolution, basePath: "", authorizationPlanKey: "xonava.notifications" })
}

export interface NotificationHttpHandlersOptions extends ActionHttpOptions {
  readonly notifications: { run(action: NotificationAction, input: unknown, options: ActionCall): Promise<unknown> }
}

export type NotificationHttpHandlers = ActionHttpHandlers<NotificationAction>

export function createNotificationHttpHandlers(options: NotificationHttpHandlersOptions): NotificationHttpHandlers {
  return createActionHttpHandlers("notifications", ROUTES, (action, input, call) => options.notifications.run(action, input, call), options)
}
