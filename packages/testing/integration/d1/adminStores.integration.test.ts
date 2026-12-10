import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { D1AtomicRecordBackend, DrizzleD1WorkflowStore, createDrizzleD1Adapter, createDrizzleD1OutboxStore, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios } from "../shared/adminStores.js"

const { jobs, jobExecutions: execs } = createD1FrameworkSchema()

describe("D1 operator actions on the real stores", () => {
  let fixture: D1Fixture
  const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => { const value = (get() as never)[property as never] as unknown; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(get()) : value } })
  let jobStore: ReturnType<typeof createDrizzleJobStore> | undefined
  const jobsStore = () => (jobStore ??= createDrizzleJobStore(createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }))
  let workflows: DrizzleD1WorkflowStore | undefined
  let outbox: ReturnType<typeof createDrizzleD1OutboxStore> | undefined
  beforeAll(async () => { fixture = await openShippedD1Database() })
  afterAll(async () => { await fixture?.close() })
  const run = async (sql: string) => { await fixture.db.prepare(sql).run() }

  defineJobAdminScenarios({ label: "d1", store: lazy(jobsStore) as never, reset: async () => { await run("DELETE FROM job_progress"); await run("DELETE FROM job_executions"); await run("DELETE FROM jobs") } })
  defineWorkflowAdminScenarios({ label: "d1", store: lazy(() => (workflows ??= new DrizzleD1WorkflowStore(fixture.db as never))), reset: async () => { await run("DELETE FROM framework_workflow_signals"); await run("DELETE FROM framework_workflows") } })
  defineOutboxAdminScenarios({
    label: "d1",
    store: lazy(() => (outbox ??= createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })))),
    reset: async () => { await run("DELETE FROM framework_outbox_delivery_records") },
  })
})
