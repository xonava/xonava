import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleAuditSinkFactory, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { supportsSavepoints } from "@xonava/core/persistence"
import { pgCertificationUrl } from "./database.js"
import { type NestedDurableEffectsHarness, mapNestedOutboxRecord, nestedItemEntity } from "../shared/nestedDurableEffects.js"
import { assertSavepointContextsAreGuarded, assertSavepointRespectsPlan, assertSavepoints } from "../shared/savepoints.js"

const items = pgTable("framework_savepoint_items", { id: text("id").primaryKey(), name: text("name").notNull() })
const audit = pgTable("framework_savepoint_audit", {
  id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), tenantId: text("tenant_id"), action: text("action").notNull(),
  resourceType: text("resource_type").notNull(), resourceId: text("resource_id").notNull(), actorId: text("actor_id").notNull(), actorType: text("actor_type").notNull(),
  impersonatedByAdminId: text("impersonated_by_admin_id"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})
const outbox = pgTable("framework_savepoint_outbox", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(),
  eventFingerprint: text("event_fingerprint").notNull(), eventType: text("event_type").notNull(), eventVersion: integer("event_version").notNull(),
  aggregateType: text("aggregate_type").notNull(), aggregateId: text("aggregate_id").notNull(), payload: jsonb("payload").notNull(), occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
})
const DROP = "DROP TABLE IF EXISTS framework_savepoint_items, framework_savepoint_audit, framework_savepoint_outbox"

describe("PostgreSQL operation savepoints", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    await pool.query(DROP)
    await pool.query("CREATE TABLE framework_savepoint_items (id text PRIMARY KEY, name text NOT NULL)")
    await pool.query("CREATE TABLE framework_savepoint_audit (id text PRIMARY KEY, created_at timestamptz NOT NULL, tenant_id text, action text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, actor_id text NOT NULL, actor_type text NOT NULL, impersonated_by_admin_id text, old_value text, new_value text, metadata text)")
    await pool.query("CREATE TABLE framework_savepoint_outbox (id text PRIMARY KEY, tenant_id text, idempotency_scope text NOT NULL, idempotency_key text NOT NULL, event_fingerprint text NOT NULL, event_type text NOT NULL, event_version integer NOT NULL, aggregate_type text NOT NULL, aggregate_id text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE (idempotency_scope, idempotency_key))")
  })
  afterAll(async () => {
    await pool.query(DROP).catch(() => undefined)
    await pool.end()
  })

  const registry = { get: (name: string) => name === "nestedItem" ? { table: items, columnMap: { id: items.id, name: items.name } } : undefined }
  const count = async (sql: string, id: string) => Number((await pool.query<{ n: string }>(sql, [id])).rows[0]!.n)
  const harness = (): NestedDurableEffectsHarness => ({
    persistence: createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never }),
    auditSinkFactory: createDrizzleAuditSinkFactory(audit),
    outboxSinkFactory: createDrizzleOutboxSinkFactory(outbox, mapNestedOutboxRecord),
    counts: async (id) => ({
      items: await count("SELECT count(*) AS n FROM framework_savepoint_items WHERE id = $1", id),
      audit: await count("SELECT count(*) AS n FROM framework_savepoint_audit WHERE resource_id = $1", id),
      outbox: await count("SELECT count(*) AS n FROM framework_savepoint_outbox WHERE aggregate_id = $1", id),
    }),
  })

  it("drops a failed step's rows, nested operation, audit, outbox records and effects with a real rollback to savepoint, nested and swallowed errors included", async () => {
    await assertSavepoints(harness(), `sp-pg-${Date.now()}`, { swallowedDatabaseErrorFailsStep: true })
  })

  it("refuses a parent context, an ended context, a concurrent step and an undeclared savepoint without a statement", async () => {
    await assertSavepointContextsAreGuarded(harness(), `sp-pg-guard-${Date.now()}`)
  })

  it("constrains a step by the operation's authorization plan", async () => {
    await assertSavepointRespectsPlan(harness(), `sp-pg-plan-${Date.now()}`)
  })

  it("declares the capability on the adapter provider and offers the method only inside a transaction", async () => {
    const persistence = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })
    expect(persistence.capabilities.execution?.["transaction.savepoint"]).toEqual({ status: "proven" })
    expect(supportsSavepoints(persistence)).toBe(false)
    await persistence.runInTransaction(async (scoped) => {
      expect(supportsSavepoints(scoped)).toBe(true)
      expect(scoped.capabilities.execution?.["transaction.savepoint"]).toEqual({ status: "proven" })
    })
    void nestedItemEntity
  })
})
