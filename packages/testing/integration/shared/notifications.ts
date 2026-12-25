import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "@xonava/core/domain"
import { createEnvelopeFromOutboxRecord, deliverOutboxMessage, type OutboxRecord, type OutboxSinkFactory, type OutboxStore } from "@xonava/core/events"
import type { FrameworkDataScrubber } from "@xonava/core/governance"
import { createInMemoryLiveBus, type LiveMessage } from "@xonava/core/live"
import { liveTopicKey } from "@xonava/core/live"
import { notificationLiveTopic, type NotificationChannelMessage, type NotificationOwner, type NotificationStore } from "@xonava/core/notifications"
import { createOperationContext, runOperation } from "@xonava/core/operation"
import { insertCommand, type PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan, durableProvenanceFromRequest } from "@xonava/core/security"
import { WEBHOOK_ENDPOINT_ENTITY, webhookEndpointRow } from "@xonava/core/webhooks"
import { runNotificationStoreContractTests } from "../../src/contracts/notification-store"
import { mapNestedOutboxRecord } from "./nestedDurableEffects.js"
import { composeNotifications, notifyShipped } from "./notificationsGuideExample.js"

export interface NotificationDriver {
  readonly label: string
  store(): NotificationStore
  /** Interactive transactions; absent on D1. */
  transaction?(): { readonly persistence: PersistenceProvider; readonly outboxSinkFactory: OutboxSinkFactory }
  /** Semantic batches, with the notification and webhook entities and the outbox table registered. */
  batch(): PersistenceProvider
  delivery(): OutboxStore
  scrubber(): FrameworkDataScrubber
  /** Outbox rows of one aggregate id, as stored: the payload is parsed. */
  outboxRows(aggregateId: string): Promise<{ readonly id: string; readonly payload: unknown }[]>
}

/** The mapping of an outbox record onto the shipped table, for the drivers. */
export const mapNotificationOutboxRecord = mapNestedOutboxRecord

let sequence = 0
const unique = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(sequence++).toString(36)}`

function requestFor(tenantId: string, subject = "user-1"): RequestContext {
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = encodeExecutionScopeId(scope)
  const issuedAt = new Date(Date.now() - 1000).toISOString()
  const actor = { id: subject, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: issuedAt } } as const
  const identity = { actor, subject: actor }
  return freezeRequestContext({
    requestId: unique("req"), correlationId: "corr-1", identity, scope, scopeId,
    authority: { identity, correlationId: "corr-1", grant: { grantId: "grant-1", source: { kind: "route", routeKey: "orders.ship" }, target: { scope, scopeId }, purpose: "orders", reason: "test", issuedAt, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: issuedAt, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: "orders.ship", operationKey: "orders.ship", definitionVersion: 1 }, signal: new AbortController().signal,
  })
}

export function defineNotificationScenarios(driver: NotificationDriver): void {
  runNotificationStoreContractTests({ name: driver.label, create: () => driver.store() })

  it(`${driver.label} notifications are composed as the guide shows`, () => {
    const guide = readFileSync(new URL("../../../../docs/guides/notifications.md", import.meta.url), "utf8")
    expect(guide).toContain("```ts\n" + readFileSync(new URL("./notificationsGuideExample.ts", import.meta.url), "utf8") + "```")
  })

  const endpoint = (tenantId: string, id: string) => webhookEndpointRow({ id, tenantId, url: "https://example.com/hook", description: "", eventTypes: ["a"], status: "active", secrets: [], consecutiveFailures: 0, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
  const modes = [...(driver.transaction === undefined ? [] : ["transaction" as const]), "batch" as const]

  describe.each(modes)(`${driver.label} notifications in a %s`, (mode) => {
    const setup = (send?: (message: NotificationChannelMessage) => Promise<void>) => {
      const sent: NotificationChannelMessage[] = []
      const signals: { scopeId: string; messages: readonly LiveMessage[] }[] = []
      const bus = createInMemoryLiveBus()
      void bus.subscribe((scopeId, messages) => { signals.push({ scopeId, messages }) })
      const service = composeNotifications({ store: driver.store(), live: bus, email: { send: async (message) => { await send?.(message); sent.push(message) } } })
      const tenant = unique("t")
      const appended: string[] = []
      /** One business operation that writes a row of its own (a webhook endpoint stands for it) and notifies. */
      const ship = (options: { readonly watchers?: readonly string[]; readonly order?: string; readonly tenant?: string; readonly rowId?: string; readonly fail?: boolean } = {}) => {
        const context = requestFor(options.tenant ?? tenant)
        const parts = mode === "transaction" ? driver.transaction!() : { persistence: driver.batch(), outboxSinkFactory: undefined }
        const order = { id: options.order ?? "o1", number: "17", watchers: options.watchers ?? ["user-1"] }
        const definition = {
          key: "orders.ship", kind: "mutation", idempotency: { mode: "forbidden" },
          authorization: { authorize: async () => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: context.identity, scope: context.scope, writableFields: new Set(Object.keys(endpoint("t", "i"))) }) }) },
          ...(mode === "transaction"
            ? { atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: never }) => { await notifyShipped(service, operation, order); if (options.fail === true) throw new Error("a later step failed"); return null } }
            : { atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: async ({ operation }: { operation: never }) => {
                await notifyShipped(service, operation, order)
                const row = endpoint(options.tenant ?? tenant, options.rowId ?? unique("whe"))
                // The same primary key twice: the database refuses the batch after the notification was inserted.
                return { commands: [insertCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, values: row }), ...(options.fail === true ? [insertCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, values: row })] : [])], result: null }
              } }),
        }
        return runOperation({ operation: createOperationContext({ persistence: parts.persistence, runtimeCapabilities: { deferredExecution: true, cache: false }, request: context, ...(parts.outboxSinkFactory === undefined ? {} : { outboxSinkFactory: parts.outboxSinkFactory }) }), definition: definition as never, input: {} })
      }
      const me: NotificationOwner = { scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: tenant }), tenantId: tenant, recipientId: "user-1" }
      const run = <A extends Parameters<typeof service.run>[0]>(action: A, input: unknown = {}, subject = "user-1") => service.run(action, input, { request: requestFor(tenant, subject) })
      /** Appends the outbox event of `id` to the delivery store once, then lets the relay try it. */
      const relay = async (id: string) => {
        const [row] = await driver.outboxRows(id)
        const request = requestFor(tenant)
        const key = { messageId: row!.id, scopeId: request.scopeId }
        if (!appended.includes(id)) {
          appended.push(id)
          const envelope = createEnvelopeFromOutboxRecord({
            id: row!.id, type: "xonava.notifications.deliver", version: 1, aggregateType: "xonava.notification", aggregateId: id, payload: row!.payload, occurredAt: new Date(), scope: request.scope, scopeId: request.scopeId, tenantId: tenant,
            correlationId: "corr-1", producer: { service: "xonava.notifications" }, provenance: durableProvenanceFromRequest(request),
          } as unknown as OutboxRecord)
          await driver.delivery().append({ envelope, scopeId: request.scopeId, idempotencyKey: `${id}:email`, state: "pending", attempt: 0, claim: null })
        }
        return (await deliverOutboxMessage({ store: driver.delivery(), key, owner: "relay", leaseMs: 5_000, publisher: service.publisher, retry: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 } as never })).outcome
      }
      return { service, sent, signals, tenant, me, ship, run, relay }
    }

    it("commits the notification, its event and the work together, then signals", async () => {
      const h = setup()
      await h.ship({ watchers: ["user-2", "user-1"] })
      const { rows } = await h.run("list")
      expect(rows).toMatchObject([{ type: "order.shipped", payload: { orderId: "o1", number: "17" }, subject: { type: "order", id: "o1" }, read: false }])
      expect((await driver.outboxRows(rows[0]!.id)).map((row) => row.payload)).toEqual([{ id: rows[0]!.id, channel: "email" }])
      expect((await h.run("list", {}, "user-2")).rows).toHaveLength(1)
      expect(h.signals.map(({ scopeId, messages }) => [scopeId, messages.map((message) => message.topic)])).toEqual([[h.me.scopeId, [liveTopicKey(notificationLiveTopic, { recipient: "user-1" }), liveTopicKey(notificationLiveTopic, { recipient: "user-2" })]]])
    })

    it("keeps nothing when the work fails", async () => {
      const h = setup()
      await expect(h.ship({ fail: true })).rejects.toThrow()
      expect((await h.run("list")).rows).toEqual([])
      expect(h.signals).toEqual([])
      await h.ship()
      expect((await h.run("list")).rows).toHaveLength(1)
    })

    it("notifies once for repeats, and the work of a repeat still commits", async () => {
      const h = setup()
      await h.ship()
      await h.ship({ watchers: ["user-1", "user-2"] })
      expect((await h.run("list")).rows).toHaveLength(1)
      expect((await h.run("list", {}, "user-2")).rows).toHaveLength(1)
    })

    it("notifies once under concurrent repeats", async () => {
      const h = setup()
      await Promise.all(Array.from({ length: 6 }, (_, index) => h.ship({ watchers: index % 2 === 0 ? ["user-1", "user-2", "user-3"] : ["user-3", "user-2", "user-1"] })))
      for (const user of ["user-1", "user-2", "user-3"]) expect((await h.run("list", {}, user)).rows).toHaveLength(1)
    })

    it("sends through the relay: a failure is retried with the same key, then dead-lettered", async () => {
      const keys: string[] = []
      let down = 1
      const h = setup(async (message) => { keys.push(message.idempotencyKey); if (down-- > 0) throw new Error("provider down") })
      await h.ship()
      const { id } = (await h.run("list")).rows[0]!
      expect(await h.relay(id)).toBe("retry_scheduled")
      expect(await h.relay(id)).toBe("published")
      expect(h.sent).toMatchObject([{ recipientId: "user-1", scopeId: h.me.scopeId, notification: { id, payload: { orderId: "o1", number: "17" } } }])
      expect(keys).toEqual([`${id}:email`, `${id}:email`])

      const broken = setup(async () => { throw new Error("provider down") })
      await broken.ship()
      const other = (await broken.run("list")).rows[0]!.id
      expect(await broken.relay(other)).toBe("retry_scheduled")
      expect(await broken.relay(other)).toBe("dead_lettered")
    })

    it("sends nothing after an archive, an erasure or a choice against the channel", async () => {
      for (const stop of [
        async (h: ReturnType<typeof setup>, id: string) => { await h.run("archive", { id }) },
        async (h: ReturnType<typeof setup>) => { await h.run("preferences.set", { type: "order.shipped", channel: "email", enabled: false }) },
        async (h: ReturnType<typeof setup>) => { expect(await driver.scrubber().scrub({ tenantId: h.tenant, resources: [{ type: "order", id: "o1" }], terms: [] } as never)).toMatchObject({ notifications: 1 }) },
      ]) {
        const h = setup()
        await h.ship()
        const { id } = (await h.run("list")).rows[0]!
        await stop(h, id)
        expect(await h.relay(id)).toBe("published")
        expect(h.sent).toEqual([])
      }
    })

    it("erases what was sent to a person or names them, in their tenant only", async () => {
      const h = setup()
      const other = setup()
      await h.ship({ watchers: ["user-1", "user-2"] })
      await h.ship({ watchers: ["user-2"], order: "user-1" })
      await other.ship()
      await h.run("preferences.set", { type: "order.shipped", channel: "email", enabled: false })
      expect(await driver.scrubber().scrub({ tenantId: h.tenant, resources: [], terms: ["user-1"] } as never)).toMatchObject({ notifications: 2, notificationPreferences: 1 })
      expect((await h.run("list")).rows).toEqual([])
      expect((await h.run("list", {}, "user-2")).rows).toHaveLength(1)
      expect((await h.run("preferences.list")).rows.find((row) => row.type === "order.shipped" && row.channel === "email")).toMatchObject({ enabled: true })
      expect((await other.run("list")).rows).toHaveLength(1)
    })
  })
}

