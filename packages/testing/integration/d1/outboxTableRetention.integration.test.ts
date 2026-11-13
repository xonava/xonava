import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxStore, OutboxTableRetentionPort } from "@xonava/core/events"
import { D1AtomicRecordBackend, createDrizzleD1OutboxStore, createDrizzleD1OutboxTableRetention } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
const outbox = sqliteTable("df_outbox_retention", { id: text("id").primaryKey(), idempotencyScope: text("idempotency_scope").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull() })

describe("D1 outbox table retention", () => {
  let fixture: D1Fixture
  let delivery: OutboxStore
  let retention: OutboxTableRetentionPort
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => (...args: unknown[]) => ((get() as never)[property as never] as (...a: unknown[]) => unknown).apply(get(), args) })
  beforeAll(async () => {
    fixture = await openD1Fixture()
    await fixture.db.exec("CREATE TABLE df_outbox_retention (id TEXT PRIMARY KEY, idempotency_scope TEXT NOT NULL, created_at INTEGER NOT NULL)")
    await fixture.db.exec("CREATE TABLE df_outbox_retention_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)")
    delivery = createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "df_outbox_retention_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
    retention = createDrizzleD1OutboxTableRetention(drizzle(fixture.db as never) as never, outbox, { delivery })
  })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  defineOutboxTableRetentionScenarios({
    label: "d1",
    retention: lazy(() => retention),
    delivery: lazy(() => delivery),
    reset: async () => { await run("DELETE FROM df_outbox_retention"); await run("DELETE FROM df_outbox_retention_records") },
    insert: async (id, ageMs) => { await run(`INSERT INTO df_outbox_retention (id, idempotency_scope, created_at) VALUES (?, ?, ${NOW_MS} - ?)`, id, OUTBOX_RETENTION_SCOPE, ageMs) },
    ids: async () => (((await fixture.db.prepare("SELECT id FROM df_outbox_retention ORDER BY id").all()).results ?? []) as { id: string }[]).map((row) => row.id),
  })
})
