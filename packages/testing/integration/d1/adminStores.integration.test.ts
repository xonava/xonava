import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { D1AtomicRecordBackend, DrizzleD1WorkflowStore, createDrizzleD1Adapter, createDrizzleD1OutboxStore, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { staticAdminPorts } from "@xonava/core/admin"
import { defineAdminAtomicityScenarios, defineJobAdminScenarios, defineOutboxAdminScenarios, defineWorkflowAdminScenarios } from "../shared/adminStores.js"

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

  const jobStoreProxy = lazy(jobsStore) as never as Parameters<typeof defineJobAdminScenarios>[0]["store"]
  const workflowStoreProxy = lazy(() => (workflows ??= new DrizzleD1WorkflowStore(fixture.db as never)))
  const outboxStoreProxy = lazy(() => (outbox ??= createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))))
  // D1 has no interactive transactions and its stores keep their own connection: reads work, every change is refused.
  const jobsDriver = { label: "d1", store: jobStoreProxy, ports: staticAdminPorts({ store: jobStoreProxy, admin: jobStoreProxy, retention: jobStoreProxy }), reset: async () => { await run("DELETE FROM job_progress"); await run("DELETE FROM job_executions"); await run("DELETE FROM jobs") } }
  const workflowsDriver = { label: "d1", store: workflowStoreProxy, ports: staticAdminPorts({ store: workflowStoreProxy, admin: workflowStoreProxy }), reset: async () => { await run("DELETE FROM framework_workflow_signals"); await run("DELETE FROM framework_workflows") } }
  const outboxDriver = { label: "d1", store: outboxStoreProxy, ports: staticAdminPorts({ store: outboxStoreProxy, admin: outboxStoreProxy, retention: outboxStoreProxy }), reset: async () => { await run("DELETE FROM framework_outbox_delivery_records") } }
  defineJobAdminScenarios(jobsDriver)
  defineWorkflowAdminScenarios(workflowsDriver)
  defineOutboxAdminScenarios(outboxDriver)
  defineAdminAtomicityScenarios({ label: "d1", jobs: jobsDriver, workflows: workflowsDriver, outbox: outboxDriver })
})
