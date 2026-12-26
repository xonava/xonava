import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { outboxClaimFence } from "@xonava/core/events"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxStore, OutboxTableRetentionPort } from "@xonava/core/events"
import { D1AtomicRecordBackend, createDrizzleD1OutboxStore, createDrizzleD1OutboxTableRetention } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { outboxEvents: outbox } = createD1FrameworkSchema()

describe("D1 outbox table retention", () => {
  let fixture: D1Fixture
  let delivery: OutboxStore
  let retention: OutboxTableRetentionPort
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => (...args: unknown[]) => ((get() as never)[property as never] as (...a: unknown[]) => unknown).apply(get(), args) })
  beforeAll(async () => {
    fixture = await openShippedD1Database(["events"])
    delivery = createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
    retention = createDrizzleD1OutboxTableRetention(drizzle(fixture.db as never) as never, outbox, { delivery })
  })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  it("deletes more delivered rows than one D1 statement can bind ids for", async () => {
    await run("DELETE FROM outbox_events")
    for (let n = 0; n < 120; n++) {
      const id = `bulk-${n}`, key = { messageId: id, scopeId: OUTBOX_RETENTION_SCOPE as never }
      await delivery.append({ envelope: { messageId: id, eventType: "e.created", payloadVersion: 1, payload: {} } as never, scopeId: key.scopeId, idempotencyKey: id, state: "pending", attempt: 0, claim: null })
      const claimed = await delivery.claim(key, "relay", 60_000)
      await delivery.markPublished(key, outboxClaimFence(claimed!)!)
      await run(`INSERT INTO outbox_events (id, idempotency_scope, idempotency_key, event_fingerprint, event_type, event_version, aggregate_type, aggregate_id, payload, occurred_at, created_at) VALUES (?1, ?2, ?1, 'fp', 'e.created', 1, 'item', ?1, '{}', ${NOW_MS}, ${NOW_MS} - 7200000)`, id, OUTBOX_RETENTION_SCOPE)
    }
    expect(await retention.prune({ olderThanMs: 3_600_000, limit: 200 })).toEqual({ deleted: 120, undelivered: 0 })
  })
  defineOutboxTableRetentionScenarios({
    label: "d1",
    retention: lazy(() => retention),
    delivery: lazy(() => delivery),
    reset: async () => { await run("DELETE FROM outbox_events"); await run("DELETE FROM framework_outbox_delivery_records") },
    insert: async (id, ageMs) => { await run(`INSERT INTO outbox_events (id, idempotency_scope, idempotency_key, event_fingerprint, event_type, event_version, aggregate_type, aggregate_id, payload, occurred_at, created_at) VALUES (?1, ?2, ?1, 'fp', 'e.created', 1, 'item', ?1, '{}', ${NOW_MS}, ${NOW_MS} - ?3)`, id, OUTBOX_RETENTION_SCOPE, ageMs) },
    ids: async () => (((await fixture.db.prepare("SELECT id FROM outbox_events ORDER BY id").all()).results ?? []) as { id: string }[]).map((row) => row.id),
  })
})
