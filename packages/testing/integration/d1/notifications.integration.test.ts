import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { createDrizzleD1Adapter, createDrizzleD1GovernanceScrubber, createDrizzleD1NotificationStore, createDrizzleD1OutboxStore, createDrizzlePersistenceProvider, D1AtomicRecordBackend, DrizzleEntityRegistry, registerNotificationEntities, registerWebhookEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineNotificationScenarios, mapNotificationOutboxRecord } from "../shared/notifications.js"

const schema = createD1FrameworkSchema()

describe("D1 notifications", () => {
  let fixture: D1Fixture
  let persistence: PersistenceProvider
  beforeAll(async () => {
    fixture = await openShippedD1Database()
    const registry = new DrizzleEntityRegistry()
    registerWebhookEntities(registry, schema)
    registerNotificationEntities(registry, schema)
    persistence = createDrizzlePersistenceProvider({
      db: createDrizzleD1Adapter(drizzle(fixture.db as never) as never), registry, outboxTable: schema.outboxEvents, mapOutboxRecord: mapNotificationOutboxRecord, auditTable: schema.auditRecords,
      idempotencyTable: schema.idempotencyReceipts, idempotencyAssertionTable: schema.idempotencyAssertions, mutationAssertionTable: schema.idempotencyAssertions,
    } as never) as never
  })
  afterAll(async () => { await fixture?.close() })
  defineNotificationScenarios({
    label: "d1",
    store: () => createDrizzleD1NotificationStore(drizzle(fixture.db as never)),
    batch: () => persistence,
    delivery: () => createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })),
    scrubber: () => createDrizzleD1GovernanceScrubber(drizzle(fixture.db as never) as never, { notifications: schema.notifications, notificationPreferences: schema.notificationPreferences }),
    outboxRows: async (id) => ((await fixture.db.prepare("SELECT id, payload FROM outbox_events WHERE aggregate_id = ?").bind(id).all()).results as { id: string; payload: string }[]).map((row) => ({ id: row.id, payload: JSON.parse(row.payload) })),
  })
})
