import pg from "pg"
import { afterAll, beforeAll, describe, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxRecord } from "@xonava/core/events"
import { DrizzlePgWorkflowStore, PgAtomicRecordBackend, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgOutboxStore, createDrizzleScheduleStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { assertTraceFromRequestToScheduledChildJob } from "../shared/traceEndToEnd.js"

const SCHEMA = "trace_e2e"
const { jobs, jobExecutions, schedules } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL: one trace from a request to a scheduled child job", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  it("follows one trace through the stores", async () => {
    const session = createPgSession(drizzle(pool) as never)
    await assertTraceFromRequestToScheduledChildJob({
      shape: "transaction",
      persistence: createDrizzlePersistenceProvider({ db: drizzle(pool), registry: { get: () => undefined } as never }),
      committed: [] as OutboxRecord[],
      deliveryStore: createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` })),
      jobStore: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: jobExecutions, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(jobExecutions) as never } }),
      workflowStore: new DrizzlePgWorkflowStore(pool, { schema: SCHEMA }),
      scheduleStore: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }),
    }, "trace-pg")
  })
})
