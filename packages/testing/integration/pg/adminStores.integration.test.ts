import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { DrizzlePgWorkflowStore, PgAtomicRecordBackend, createDrizzleJobStore, createDrizzlePgOutboxStore, createPgSession, type DrizzleJobStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios } from "../shared/adminStores.js"

const SCHEMA = "df_admin_stores"
const { jobs, jobExecutions: execs } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL operator actions on the real stores", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const session = createPgSession(drizzle(pool) as never)
  const jobStore = createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) as DrizzleJobStore
  const workflowStore = new DrizzlePgWorkflowStore(pool, { schema: SCHEMA })
  const outboxStore = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineJobAdminScenarios({ label: "postgres", store: jobStore as never, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.jobs, ${SCHEMA}.job_executions, ${SCHEMA}.job_progress`) } })
  defineWorkflowAdminScenarios({ label: "postgres", store: workflowStore, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.workflow_signals, ${SCHEMA}.workflows`) } })
  defineOutboxAdminScenarios({ label: "postgres", store: outboxStore, reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox_delivery_records`) } })
})
