import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { AuditRetentionPort } from "@xonava/core/events"
import { createDrizzleD1AuditRetention } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"
import { defineAuditRetentionScenarios } from "../shared/auditRetention.js"

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

/** Each representation of createdAt that D1 audit retention supports, and how a row of a given age is written in it. */
const VARIANTS = [
  { label: "d1 iso-text", table: sqliteTable("df_audit_text", { id: text("id").primaryKey(), createdAt: text("created_at").notNull() }), type: "TEXT", value: `strftime('%Y-%m-%dT%H:%M:%fZ', (${NOW_MS} - ?) / 1000.0, 'unixepoch')` },
  { label: "d1 epoch-ms", table: sqliteTable("df_audit_ms", { id: text("id").primaryKey(), createdAt: integer("created_at").notNull() }), type: "INTEGER", value: `${NOW_MS} - ?` },
  { label: "d1 timestamp-ms", table: sqliteTable("df_audit_ts_ms", { id: text("id").primaryKey(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull() }), type: "INTEGER", value: `${NOW_MS} - ?` },
  { label: "d1 timestamp", table: sqliteTable("df_audit_ts", { id: text("id").primaryKey(), createdAt: integer("created_at", { mode: "timestamp" }).notNull() }), type: "INTEGER", value: `(${NOW_MS} - ?) / 1000` },
] as const

for (const variant of VARIANTS) {
  describe(`D1 audit retention (${variant.label})`, () => {
    let fixture: D1Fixture
    let retention: AuditRetentionPort
    const name = (variant.table as unknown as { [key: symbol]: string })[Symbol.for("drizzle:Name")]
    beforeAll(async () => {
      fixture = await openD1Fixture()
      await fixture.db.exec(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, created_at ${variant.type} NOT NULL)`)
      retention = createDrizzleD1AuditRetention(drizzle(fixture.db as never) as never, variant.table)
    })
    afterAll(async () => { await fixture?.close() })
    defineAuditRetentionScenarios({
      label: variant.label,
      retention: { prune: (request) => retention.prune(request) },
      reset: async () => { await fixture.db.prepare(`DELETE FROM ${name}`).run() },
      insert: async (id, ageMs) => { await fixture.db.prepare(`INSERT INTO ${name} (id, created_at) VALUES (?, ${variant.value})`).bind(id, ageMs).run() },
      ids: async () => (((await fixture.db.prepare(`SELECT id FROM ${name} ORDER BY id`).all()).results ?? []) as { id: string }[]).map((row) => row.id),
    })
  })
}
