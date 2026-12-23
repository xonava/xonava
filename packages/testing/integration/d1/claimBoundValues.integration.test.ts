import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { createDrizzleD1Adapter, createDrizzleJobStore, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/persistence"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { authorityFor } from "../shared/executionAuthority.js"

// D1 refuses a statement with more than 100 bound parameters, so no claim may bind a value per claimed row.
const { jobs, jobExecutions: execs, schedules, outboxEvents: outbox } = createD1FrameworkSchema()
const COUNT = 130
const ids = Array.from({ length: COUNT }, (_, index) => `row-${String(index).padStart(3, "0")}`)
const due = new Date("2026-01-01T00:00:00.000Z")
const system = { scope: "system", systemKey: "sys-1" } as const

let fixture: D1Fixture
beforeAll(async () => { fixture = await openShippedD1Database() })
afterAll(async () => { await fixture?.close() })
const session = () => createDrizzleD1Adapter(drizzle(fixture.db as never) as never).repository

describe("D1 bound values in claims", () => {
  it("claims more due schedules than one statement could bind values for", async () => {
    const store = createDrizzleScheduleStore(session(), { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } })
    for (const id of ids) {
      await store.createSchedule!({
        requester: system, now: due, authority: authorityFor({ kind: "system", systemKey: "sys-1" }, { actorId: "creator" }),
        schedule: { id, executionScope: { kind: "system", systemKey: "sys-1" }, jobType: "sched.job", jobVersion: 1, payload: {}, cronExpression: "0 * * * *", timezone: "UTC", overlapPolicy: { type: "skip" }, misfirePolicy: { type: "queue_all" } },
      } as never)
    }
    await fixture.db.prepare("UPDATE schedules SET next_run_at = ?").bind(due.getTime()).run()
    const claims = await store.claimDueSchedules({ requester: system, workerId: "w-1", limit: 1000, leaseDurationMs: 60_000 } as never)
    expect(claims.map((claim) => claim.scheduleId).sort()).toEqual(ids)
    expect(new Set(claims.map((claim) => claim.fence.token)).size).toBe(COUNT)
    expect(await store.claimDueSchedules({ requester: system, workerId: "w-2", limit: 1000, leaseDurationMs: 60_000 } as never)).toEqual([])
  })

  it("reads back more claimed jobs than one statement could bind values for, without UPDATE ... RETURNING", async () => {
    const plain = Object.create(session()) as ReturnType<typeof session>
    Object.defineProperty(plain, "updateReturning", { value: undefined })
    const store = createDrizzleJobStore(plain, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
    for (let index = 0; index < 60; index++) {
      await store.enqueue({ requester: system, job: { executionScope: { kind: "system", systemKey: "sys-1" }, jobType: "bulk", jobVersion: 1, payload: {}, runAt: due } })
    }
    const claimed = await store.claimDue({ requester: system, workerId: "w-1", limit: 60, leaseDurationMs: 60_000 })
    expect(claimed).toHaveLength(60)
  })

  it("replays a batch of more outbox records than one lookup could bind", async () => {
    const scope = { kind: "system", systemKey: "sys-1" } as const
    const records = ids.map((id) => ({ kind: "internal", id, type: "item.created", version: 1, tenantId: null, scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "item", aggregateId: id, payload: { id }, idempotencyKey: id, occurredAt: due }) as OutboxRecord)
    const persistence = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry: { get: () => undefined } as never })
    const sink = createDrizzleOutboxSinkFactory(outbox, (record) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })).create(persistence)
    await sink.appendMany!(records)
    await sink.appendMany!(records)
    const row = await fixture.db.prepare("SELECT count(*) AS n FROM outbox_events").first<{ n: number }>()
    expect(row?.n).toBe(COUNT)
  })
})
