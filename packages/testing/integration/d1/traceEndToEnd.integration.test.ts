import { describe, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxRecord } from "@xonava/core/events"
import { D1AtomicRecordBackend, DrizzleD1WorkflowStore, createDrizzleD1Adapter, createDrizzleD1OutboxStore, createDrizzleJobStore, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database } from "./database.js"
import { assertTraceFromRequestToScheduledChildJob } from "../shared/traceEndToEnd.js"

const { jobs, jobExecutions, schedules } = createD1FrameworkSchema()

describe("D1: one trace from a request to a scheduled child job", () => {
  it("follows one trace through the stores", async () => {
    const fixture = await openShippedD1Database()
    try {
      const session = createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository
      // D1 has no interactive transactions: the request's mutation is an atomic batch, whose plan carries the outbox records.
      const committed: OutboxRecord[] = []
      const persistence = {
        dialect: "cloudflare-d1",
        capabilities: { interactiveTransactions: false, atomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, semanticAtomicBatch: true },
        repository: () => ({}),
        executeAtomicBatch: async () => [],
        executeSemanticAtomicBatch: async (items: readonly { kind: string; record?: OutboxRecord }[]) => {
          for (const item of items) if (item.kind === "outbox" && item.record) committed.push(item.record)
          return items.map((item) => ({ kind: item.kind, result: null }))
        },
      }
      await assertTraceFromRequestToScheduledChildJob({
        shape: "atomic-batch",
        persistence: persistence as never,
        committed,
        deliveryStore: createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: fixture.db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` })),
        jobStore: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: jobExecutions, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(jobExecutions) as never } }),
        workflowStore: new DrizzleD1WorkflowStore(fixture.db as never),
        scheduleStore: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }),
      }, "trace-d1")
    } finally {
      await fixture.close()
    }
  })
})
