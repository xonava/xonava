# Send notifications

Notifications are in `@xonava/core/notifications`: an inbox per person, their choices, and other channels such as email that
you implement. The rules they follow are in [the specification](../spec/notifications.md).

## Before you start

Apply the notification migration of your database (PostgreSQL `0024_notifications.sql`, MySQL `0026_notifications.sql`, D1
`0025_notifications.sql`). For channels other than the inbox you also need the transactional outbox and its relay.

## The composition

This file is compiled and run by the PostgreSQL, MySQL and D1 integration suites, which fail when it differs from what
is shown here.

```ts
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
```

The store comes from your adapter: `createDrizzlePgNotificationStore(db)`, `createDrizzleMySqlNotificationStore(db)` or
`createDrizzleD1NotificationStore(drizzle(env.DB))`.

## Notify

Call `notify` inside the operation that does the work. The notification and the work then commit together, or neither does.

- **PostgreSQL and MySQL:** in `execute` of a mutation.
- **D1, and any operation with `atomicity: { kind: "atomic-batch" }`:** in `prepare` of an operation with `commands: "semantic"`.
  Register the table with the provider first: `registerNotificationEntities(registry, schema)`.
- **No operation at all:** in a script or another framework, pass `createCallerContext({ scope, principal })`. The notification is
  written at once. This works for types with only the inbox. See [use one domain with a database](use-one-domain-with-a-database.md#notifications).

You choose the recipients, at most 100 a call. Use principal ids of the operation's scope: the framework cannot know who
belongs to a tenant. To reach more people, enqueue a job that calls `notify` once per page of them, with the same `dedupeKey`.

`dedupeKey` says what makes a repeat the same notification. The second call with the same type, key and recipient does nothing.

## Show the inbox

`createNotificationHttpHandlers` serves these routes. The recipient is always the subject of the session.

| Route                              | Does                                                                 |
| ---------------------------------- | -------------------------------------------------------------------- |
| `GET /notifications`               | Newest first; `unread`, `archived`, `after` and `limit` (at most 100) |
| `GET /notifications/unread-count`  | `{ count, more }`; `more` is true above 99, so show "99+"             |
| `POST /notifications/{id}/read`    | Marks one read                                                       |
| `POST /notifications/read-all`     | Marks everything up to `upTo` read                                   |
| `POST /notifications/{id}/archive` | Moves one out of the inbox                                           |
| `GET /notifications/preferences`   | Every type and channel, with the choice or the default               |
| `PUT /notifications/preferences`   | Switches one type on or off for one channel                          |

```ts
const handlers = createNotificationHttpHandlers({ notifications, normalization, adapterDeps })
// Add these to normalization.routeBindings, and the contracts to generateOpenApiDocument({ operations }).
const bindings = notificationRouteBindings({ scopeResolution })
const contracts = notificationRouteContracts()
```

For `read-all`, send the id of the newest notification the person can see. What arrived after it stays unread. When the
answer has `complete: false`, send the same request again.

The payload is data, not text to show: your client turns `type` and `payload` into words in the person's language. A payload
that can no longer be read is `null`; show a general text for it.

## Other channels

Implement `NotificationChannelPort`. It gets the notification, the recipient's id and an `idempotencyKey`, looks up the
address, and sends:

```ts
const email: NotificationChannelPort = {
  async send({ notification, recipientId, idempotencyKey }, io) {
    const address = await addressOf(recipientId)
    if (address === null) return // Nothing to send to: done, not a failure.
    await provider.send({ to: address, ...render(notification) }, { idempotencyKey, signal: io?.signal })
  },
}
```

Give `notifications.publisher` to the outbox relay, next to your other consumers. Throwing makes the relay try again with its
backoff and, in the end, put the message in the dead letters. Delivery is at least once, so pass `idempotencyKey` on.

## Live updates

Pass a `LiveBus` as `live` and the recipient's open connections hear that something changed. The message holds only the
notification's id; the client then reads the inbox again. An operation that notifies then needs the `deferredExecution` runtime
capability.

Add `notificationLiveTopic` to the `topics` of your [live hub](live-updates.md). It admits only the person themself. The client
subscribes to `xonava.notifications` with `{ recipient: <their own principal id> }`.

## Change a payload

Raise `version` and add one upcaster per step, as for events. Rows already stored are read through them. Keep a definition
until its last notification is delivered and has expired.

## Keep and erase

Add `notifications.retentionPrune()` to the [retention runner](../spec/execution.md). A notification is kept for its definition's `retention`,
else for `retentionDays` (90). For erasure, give the governance scrubber the `notifications` and `notificationPreferences` tables.
