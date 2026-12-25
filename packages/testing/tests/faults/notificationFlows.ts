import { createNotificationHttpHandlers, notificationRouteBindings } from "@xonava/adapters/http"
import { createDrizzleD1NotificationStore, registerNotificationEntities } from "@xonava/adapters/drizzle-d1"
import { createEventEnvelope } from "@xonava/core/events"
import type { LiveBus } from "@xonava/core/live"
import { NOTIFICATION_DELIVERY_EVENT_TYPE, type NotificationStore } from "@xonava/core/notifications"
import { createOperationContext, runOperation } from "@xonava/core/operation"
import { updateCommand } from "@xonava/core/persistence"
import { canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest"
import { composeNotifications, notifyShipped } from "../../integration/shared/notificationsGuideExample"
import { provenanceFor } from "../../integration/shared/executionAuthority"
import { requestOf, unrestricted } from "./compositeFlows"
import type { Flow } from "./explore"
import { httpOutcome, ITEM, ITEM_ID, items, itemWorld, tables, TENANT, type Commit } from "./itemWorld"
import type { Recorder } from "./recorder"
import { START } from "./time"

const SCOPE = { kind: "tenant", tenantId: TENANT } as const
const NOTIFICATION_ID = "ntf_0lz0000001a"

async function notificationWorld(recorder: Recorder, commit: Commit = "batch") {
  const world = await itemWorld(recorder, { commit, audit: false, register: (registry) => { registerNotificationEntities(registry, tables) } })
  const raw = createDrizzleD1NotificationStore(world.database.db)
  // The interactive provider of these flows is the same connection, so its store writes inside the open transaction.
  const wrap = (store: NotificationStore): NotificationStore => recorder.wrap(store, { name: "notifications", ports: ["NotificationStore"] })
  const store = wrap(raw)
  const received = new Set<string>()
  const bus = recorder.wrap<Pick<LiveBus, "publish">>({ publish: () => Promise.resolve() }, { name: "live", ports: ["LiveBus"] })
  const service = composeNotifications({
    store: commit === "batch" ? store : { ...store, bind: () => wrap(raw) }, live: bus as LiveBus,
    // The provider keeps the keys it has seen: delivery is at least once.
    email: recorder.wrap({ send: (message: { readonly idempotencyKey: string }) => { received.add(message.idempotencyKey); return Promise.resolve() } }, { name: "email", ports: ["NotificationChannelPort"] }) as never,
  })
  const rows = () => world.database.rows("SELECT recipient_id, type, payload, folder, unread FROM framework_notifications ORDER BY recipient_id")
  const insert = () => raw.insert([{
    id: NOTIFICATION_ID, scopeId: requestOf("amy", "x").scopeId, tenantId: TENANT, recipientId: "amy", type: "order.shipped", payloadVersion: 1, payload: "{\"number\":\"17\",\"orderId\":\"o1\"}", subjectType: null, subjectId: null,
    dedupeKey: "o1", folder: "inbox", unread: true, createdAt: new Date(START).toISOString(), readAt: null, expiresAt: "2999-01-01T00:00:00.000Z",
  }])
  return { world, service, rows, received, insert }
}

/** A business change that notifies two people: the row, both notifications and their events commit together. */
const notify = (commit: Commit): Flow => ({
  name: `notify (${commit})`,
  world: async (recorder) => {
    const { world, service, rows } = await notificationWorld(recorder, commit)
    await world.insertItem()
    const request = requestOf("amy", "items.ship")
    const order = { id: "o1", number: "17", watchers: ["amy", "ben"] }
    const rename = { id: ITEM_ID, values: { name: "shipped" } }
    return {
      act: async () => {
        await runOperation({
          operation: createOperationContext({
            persistence: world.persistence, runtimeCapabilities: { deferredExecution: true, cache: false }, telemetry: world.telemetry, tracing: world.tracing, request,
            ...(commit === "transaction" ? { outboxSinkFactory: { create: () => world.outboxSink() } } : {}),
          }),
          definition: {
            key: "items.ship", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: { authorize: () => Promise.resolve({ allowed: true, plan: unrestricted(request, "name") }) },
            ...(commit === "batch"
              ? { atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: async ({ operation }: { operation: never }) => { await notifyShipped(service, operation, order); return { commands: [updateCommand({ entity: { name: ITEM.name, primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: Object.keys(ITEM.fields) }, ...rename })], result: { shipped: true } } } }
              : { atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: never }) => { await notifyShipped(service, operation, order); await world.database.db.update(items).set({ name: "shipped" }).run(); return { shipped: true } } }),
          } as never,
          input: {},
        })
        return { ok: true, answer: { shipped: true } }
      },
      // A repeat in a batch adds an event that names a notification that was not stored; the relay then sends nothing (the delivery flow's contract).
      state: () => Promise.resolve([["work", { item: world.database.rows("SELECT name FROM items"), notifications: rows(), events: world.database.rows("SELECT event_type, count(*) AS n FROM outbox_events WHERE aggregate_id IN (SELECT id FROM framework_notifications) GROUP BY event_type") }]]),
      crash: world.crash,
    }
  },
})

const http = (name: string, act: (handlers: ReturnType<typeof createNotificationHttpHandlers>) => Promise<Response>): Flow => ({
  name,
  world: async (recorder) => {
    const { world, service, rows, insert } = await notificationWorld(recorder)
    await insert()
    const session = trustedSession(SCOPE)
    const base = canonicalRequestNormalization({ ...session, identity: requestOf("amy", "x").identity } as never)
    const handlers = createNotificationHttpHandlers({
      notifications: service,
      normalization: { ...base, routeBindings: { ...base.routeBindings, ...notificationRouteBindings({ scopeResolution: { kind: "fixed", scope: SCOPE } }) } },
      adapterDeps: { assertValidCsrf: () => undefined, telemetry: world.telemetry, metrics: world.metrics, tracing: world.tracing } as never,
    })
    return { act: async () => httpOutcome(await act(handlers)), state: () => Promise.resolve([["notifications", rows()]]), crash: world.crash }
  },
})
const request = (method: string, path: string) => new Request(`https://faults.test/notifications${path}`, { method })

const list = http("notification list", (handlers) => handlers.list(request("GET", "?limit=10")))
const read = http("notification read", (handlers) => handlers.read(request("POST", `/${NOTIFICATION_ID}/read`), { id: NOTIFICATION_ID }))

/** The relay hands the event over: the notification is read, the choice is read, and the channel is called. */
const channel: Flow = {
  name: "notification channel delivery",
  world: async (recorder) => {
    const { world, service, received, insert } = await notificationWorld(recorder)
    await insert()
    const envelope = createEventEnvelope({ messageId: "message-1", eventType: NOTIFICATION_DELIVERY_EVENT_TYPE, payloadVersion: 1, occurredAt: new Date(START).toISOString(), scope: SCOPE, correlationId: "corr-amy", producer: { service: "faults" }, provenance: provenanceFor(SCOPE, "amy"), payload: { id: NOTIFICATION_ID, channel: "email" } })
    return {
      act: async () => { await service.publisher.publish(envelope, AbortSignal.timeout(20_000)); return { ok: true, answer: { sent: received.size } } },
      state: () => Promise.resolve([["sent", [...received]]]),
      crash: world.crash,
    }
  },
}

export const notificationFlows: readonly Flow[] = [notify("batch"), notify("transaction"), list, read, channel]
