import pg from "pg"
import { afterAll, beforeAll, describe, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { PgAtomicRecordBackend, createDrizzlePgOutboxStore, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { assertTraceContinuesThroughOutbox, mapTraceOutboxRecord } from "../shared/tracePropagation.js"

const outbox = pgTable("otel_outbox", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(),
  eventFingerprint: text("event_fingerprint").notNull(), eventType: text("event_type").notNull(), eventVersion: integer("event_version").notNull(),
  aggregateType: text("aggregate_type").notNull(), aggregateId: text("aggregate_id").notNull(), payload: jsonb("payload").notNull(), provenance: jsonb("provenance"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(), traceContext: text("trace_context"),
})

describe("PostgreSQL trace propagation through the outbox", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    await pool.query("DROP TABLE IF EXISTS otel_outbox, otel_delivery_records")
    await pool.query("CREATE TABLE otel_outbox (id text PRIMARY KEY, tenant_id text, idempotency_scope text NOT NULL, idempotency_key text NOT NULL, event_fingerprint text NOT NULL, event_type text NOT NULL, event_version integer NOT NULL, aggregate_type text NOT NULL, aggregate_id text NOT NULL, payload jsonb NOT NULL, provenance jsonb, occurred_at timestamptz NOT NULL, trace_context text, UNIQUE (idempotency_scope, idempotency_key))")
    await pool.query("CREATE TABLE otel_delivery_records (record_key text PRIMARY KEY, record jsonb NOT NULL, revision bigint NOT NULL DEFAULT 0)")
  })
  afterAll(async () => {
    await pool.query("DROP TABLE IF EXISTS otel_outbox, otel_delivery_records").catch(() => undefined)
    await pool.end()
  })

  it("continues the producer's trace in the delivery consumer span", async () => {
    await assertTraceContinuesThroughOutbox({
      shape: "transaction",
      persistence: createDrizzlePersistenceProvider({ db: drizzle(pool), registry: { get: () => undefined } as never }),
      outboxSinkFactory: createDrizzleOutboxSinkFactory(outbox, mapTraceOutboxRecord),
      readStoredTraceContext: async (aggregateId) => (await pool.query<{ trace_context: string | null }>("SELECT trace_context FROM otel_outbox WHERE aggregate_id = $1", [aggregateId])).rows[0]?.trace_context,
      deliveryStore: createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: "otel_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })),
    }, `otel-pg-${Date.now()}`)
  })
})
