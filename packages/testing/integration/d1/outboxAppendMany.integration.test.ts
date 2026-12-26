import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineOutboxAppendManyScenarios } from "../shared/outboxAppendMany.js"

const { outboxEvents: outbox } = createD1FrameworkSchema()

describe("D1 outbox appendMany", () => {
  let fixture: D1Fixture
  beforeAll(async () => { fixture = await openShippedD1Database(["events"]) })
  afterAll(async () => { await fixture?.close() })
  defineOutboxAppendManyScenarios({
    label: "d1",
    openSink: () => {
      let count = 0
      const db = drizzle(fixture.db as never, { logger: { logQuery: () => { count += 1 } } })
      const persistence = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never })
      return { sink: createDrizzleOutboxSinkFactory(outbox, (record) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })).create(persistence), statements: () => count }
    },
    reset: async () => { await fixture.db.prepare("DELETE FROM outbox_events").run() },
    snapshot: async () => (((await fixture.db.prepare("SELECT id, idempotency_scope, idempotency_key, event_fingerprint, event_type, aggregate_id, payload FROM outbox_events ORDER BY id").all()).results ?? []) as object[]).map((row) => JSON.stringify(row)),
  })
})
