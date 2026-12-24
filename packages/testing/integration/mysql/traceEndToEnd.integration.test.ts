import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import type { OutboxRecord } from "@xonava/core/events"
import { DrizzleMySqlEntityRegistry, DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, DrizzleMySqlWorkflowStore, createDrizzleMySqlPersistenceProvider, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { applyShippedMySqlMigrations } from "./frameworkMigrations.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { assertTraceFromRequestToScheduledChildJob } from "../shared/traceEndToEnd.js"

const DATABASE = uniqueMySqlDatabase("trace_e2e")

describe("MySQL: one trace from a request to a scheduled child job", () => {
  let admin: Pool
  let pool: Pool
  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    const url = new URL(mysqlCertificationUrl())
    url.pathname = `/${DATABASE}`
    pool = mysql.createPool({ uri: url.toString(), connectionLimit: 8 })
    await applyShippedMySqlMigrations(pool)
  })
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin?.end() })

  it("follows one trace through the stores", async () => {
    await assertTraceFromRequestToScheduledChildJob({
      shape: "transaction",
      persistence: createDrizzleMySqlPersistenceProvider({ db: drizzle(pool as never) as never, registry: new DrizzleMySqlEntityRegistry() }),
      committed: [] as OutboxRecord[],
      deliveryStore: createMySqlOutboxStore(pool),
      jobStore: new DrizzleMySqlJobStore(pool),
      workflowStore: new DrizzleMySqlWorkflowStore(pool),
      scheduleStore: new DrizzleMySqlScheduleStore(pool),
    }, "trace-mysql")
  })
})
