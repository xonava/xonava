import { describe, it } from "vitest"
import { bigint, datetime, json, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { assertTraceContinuesThroughOutbox, mapTraceOutboxRecord } from "../shared/tracePropagation.js"

const outbox = mysqlTable("otel_outbox", {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }), idempotencyScope: varchar("idempotency_scope", { length: 255 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(), eventFingerprint: varchar("event_fingerprint", { length: 128 }).notNull(), eventType: varchar("event_type", { length: 100 }).notNull(),
  eventVersion: bigint("event_version", { mode: "number" }).notNull(), aggregateType: varchar("aggregate_type", { length: 100 }).notNull(), aggregateId: varchar("aggregate_id", { length: 100 }).notNull(),
  payload: json("payload").notNull(), provenance: json("provenance"), occurredAt: datetime("occurred_at", { mode: "date", fsp: 3 }).notNull(), traceContext: text("trace_context"),
})

describe("MySQL trace propagation through the outbox", () => {
  it("continues the producer's trace in the delivery consumer span", async () => {
    const { pool, db } = await openMySqlFixture()
    try {
      await pool.query("DROP TABLE IF EXISTS otel_outbox")
      await pool.query("CREATE TABLE otel_outbox (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NULL, idempotency_scope VARCHAR(255) NOT NULL, idempotency_key VARCHAR(255) NOT NULL, event_fingerprint VARCHAR(128) NOT NULL, event_type VARCHAR(100) NOT NULL, event_version INT NOT NULL, aggregate_type VARCHAR(100) NOT NULL, aggregate_id VARCHAR(100) NOT NULL, payload JSON NOT NULL, provenance JSON NULL, occurred_at DATETIME(3) NOT NULL, trace_context TEXT NULL, UNIQUE KEY otel_outbox_uq (idempotency_scope, idempotency_key)) ENGINE=InnoDB")
      await assertTraceContinuesThroughOutbox({
        shape: "transaction",
        persistence: createDrizzleMySqlPersistenceProvider({ db, registry: { get: () => undefined } as never }),
        outboxSinkFactory: createDrizzleMySqlOutboxSinkFactory(outbox, mapTraceOutboxRecord),
        readStoredTraceContext: async (aggregateId) => ((await pool.query("SELECT trace_context FROM otel_outbox WHERE aggregate_id = ?", [aggregateId]))[0] as { trace_context: string | null }[])[0]?.trace_context,
        deliveryStore: createMySqlOutboxStore(pool),
      }, `otel-mysql-${Date.now()}`)
    } finally {
      await pool.query("DROP TABLE IF EXISTS otel_outbox").catch(() => undefined)
      await pool.end()
    }
  })
})
