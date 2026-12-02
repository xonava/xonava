import { describe, it } from "vitest"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxRecord } from "@xonava/core/events"
import { D1AtomicRecordBackend, createDrizzleD1OutboxStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture } from "./database.js"
import { assertTraceContinuesThroughOutbox } from "../shared/tracePropagation.js"

describe("D1 trace propagation through the outbox", () => {
  it("continues the producer's trace in the delivery consumer span", async () => {
    const fixture = await openD1Fixture()
    try {
      await fixture.db.exec("CREATE TABLE otel_delivery_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)")
      // D1 has no interactive transactions, so a mutation is an atomic batch: the stub provider captures the batch plan that
      // the real D1 outbox sink would commit, and the real D1 delivery store carries the envelope.
      const batchRecords: OutboxRecord[] = []
      const persistence = {
        dialect: "cloudflare-d1",
        capabilities: { interactiveTransactions: false, atomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false },
        repository: () => ({}),
        executeAtomicBatch: async (plan: { items: readonly { kind: string; record?: OutboxRecord }[] }) => {
          for (const item of plan.items) if (item.kind === "outbox" && item.record) batchRecords.push(item.record)
          return plan.items.map((item) => ({ kind: item.kind, result: null }))
        },
      }
      await assertTraceContinuesThroughOutbox({
        shape: "atomic-batch",
        persistence: persistence as never,
        outboxSinkFactory: { create: () => { throw new Error("unused: the atomic batch carries the outbox records") } },
        batchRecords,
        readStoredTraceContext: async () => undefined,
        deliveryStore: createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "otel_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })),
      }, `otel-d1-${Date.now()}`)
    } finally {
      await fixture.close()
    }
  })
})
