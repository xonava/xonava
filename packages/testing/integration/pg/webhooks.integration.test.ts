import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleAuditSinkFactory, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, createDrizzlePgWebhookStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineWebhookScenarios } from "../shared/webhooks.js"

const SCHEMA = "df_webhooks"
const schema = createPgFrameworkSchema({ schema: SCHEMA })
const { jobs, jobExecutions: execs } = schema
const auditTable = pgSchema(SCHEMA).table("admin_audit", {
  id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), tenantId: text("tenant_id"), action: text("action").notNull(),
  resourceType: text("resource_type").notNull(), resourceId: text("resource_id").notNull(), actorId: text("actor_id").notNull(), actorType: text("actor_type").notNull(),
  impersonatedByAdminId: text("impersonated_by_admin_id"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})

describe("PostgreSQL webhooks", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const db = drizzle(pool) as never
  const jobStore = createDrizzleJobStore(createPgSession(db), { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  const persistence = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never })
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["webhooks", "events", "audit", "jobs", "idempotency"])
    await pool.query(`CREATE TABLE ${SCHEMA}.admin_audit (id text PRIMARY KEY, created_at timestamptz NOT NULL, tenant_id text, action text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, actor_id text NOT NULL, actor_type text NOT NULL, impersonated_by_admin_id text, old_value text, new_value text, metadata text)`)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineWebhookScenarios({
    label: "postgres",
    store: () => createDrizzlePgWebhookStore(db, schema),
    jobs: () => jobStore,
    persistence: () => persistence,
    auditSinkFactory: () => createDrizzleAuditSinkFactory(auditTable) as never,
    idempotency: () => createDrizzlePgIdempotencyStore<unknown>(db, schema.idempotencyReceipts as never),
    auditRows: async (action, id) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.admin_audit WHERE action = $1 AND resource_id = $2`, [action, id])).rows[0].n),
  })
})
