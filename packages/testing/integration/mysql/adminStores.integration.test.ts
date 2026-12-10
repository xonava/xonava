import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlJobStore, DrizzleMySqlWorkflowStore, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { applyMySqlByteExactIdentifiersMigration, applyMySqlJobScopeKeyMigration, bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl } from "./database.js"
import { defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios } from "../shared/adminStores.js"

const DATABASE = "framework_df_admin_stores"

describe("MySQL operator actions on the real stores", () => {
  let pool: Pool
  let admin: Pool
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => { const value = (get() as never)[property as never] as unknown; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(get()) : value } })
  let jobsStore: DrizzleMySqlJobStore | undefined
  let workflows: DrizzleMySqlWorkflowStore | undefined
  let outbox: ReturnType<typeof createMySqlOutboxStore> | undefined
  beforeAll(async () => {
    admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), database: DATABASE, connectionLimit: 10 })
    await bootstrapMySqlFixture(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool, ["jobs", "job_executions"])
  })
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin?.end() })

  defineJobAdminScenarios({ label: "mysql", store: lazy(() => (jobsStore ??= new DrizzleMySqlJobStore(pool, { executionHistory: "required" }))) as never, reset: async () => { await pool.query("DELETE FROM job_progress"); await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs") } })
  defineWorkflowAdminScenarios({ label: "mysql", store: lazy(() => (workflows ??= new DrizzleMySqlWorkflowStore(pool))), reset: async () => { await pool.query("DELETE FROM workflow_signals"); await pool.query("DELETE FROM workflows") } })
  defineOutboxAdminScenarios({ label: "mysql", store: lazy(() => (outbox ??= createMySqlOutboxStore(pool))), reset: async () => { await pool.query("DELETE FROM atomic_records") } })
})
