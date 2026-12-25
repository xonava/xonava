import type { LiveBus } from "@xonava/core/live"
import { createNotifications, defineNotification, type NotificationChannelPort, type NotificationStore, type Notifications } from "@xonava/core/notifications"
import type { MutationOperationContext } from "@xonava/core/operation"
import { z } from "zod"

export const orderShipped = defineNotification({
  type: "order.shipped",
  version: 1,
  // Ids and the few values the text needs. The rest is read when the notification is shown.
  payload: z.object({ orderId: z.string(), number: z.string() }),
  channels: { inbox: "on", email: "on" },
})

export const passwordChanged = defineNotification({
  type: "account.password-changed",
  version: 1,
  payload: z.object({}),
  channels: { inbox: "on", email: "on" },
  // Nobody can switch it off.
  mandatory: true,
  retention: { days: 365 },
})

export interface NotificationParts {
  readonly store: NotificationStore
  readonly email: NotificationChannelPort
  readonly live?: LiveBus
}

/** Register `publisher` with the outbox relay and `retentionPrune()` with the retention runner. */
export function composeNotifications(parts: NotificationParts): Notifications {
  return createNotifications({
    definitions: [orderShipped, passwordChanged],
    store: parts.store,
    channels: { email: parts.email },
    ...(parts.live === undefined ? {} : { live: parts.live }),
  })
}

/** Called from `execute` of the operation that ships the order. */
export async function notifyShipped(notifications: Notifications, operation: MutationOperationContext, order: { readonly id: string; readonly number: string; readonly watchers: readonly string[] }): Promise<void> {
  await notifications.notify(operation, {
    type: "order.shipped",
    recipients: order.watchers,
    payload: { orderId: order.id, number: order.number },
    // The same order shipped twice, or this operation retried, notifies once.
    dedupeKey: order.id,
    subject: { type: "order", id: order.id },
  })
}
