import { consumeInboxMessage, createEventEnvelope, deliverOutboxMessage, type EventEnvelope, type InboxKey, type InboxRecord, type OutboxDeliveryKey, type OutboxDeliveryRecord } from "@xonava/core/events"
import { createJobRegistry, dispatchDueJobs, materializeDueSchedules } from "@xonava/core/execution"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows } from "@xonava/core/workflow"
import { createDrizzleD1Adapter, createDrizzleD1OutboxStore, createDrizzleJobStore, createDrizzleScheduleStore, D1AtomicRecordBackend, DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { getTableColumns } from "drizzle-orm"
import { authorityFor, provenanceFor } from "../../integration/shared/executionAuthority"
import { FencedInboxStore, type AtomicRecordBackend } from "../../../adapters/src/drizzle-shared/fencedDeliveryStateMachine"
import type { Database } from "./database"
import type { Flow } from "./explore"
import { ITEM, ITEM_ID, itemWorld, tables, TENANT, type Item, type ItemWorld } from "./itemWorld"
import { START } from "./time"

const SCOPE = { kind: "tenant", tenantId: TENANT } as const
export const WORKER = { scope: "tenant", tenantId: TENANT, actorId: "worker" } as const

const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })
/** The job store of the database of `world`. */
export const itemJobs = (world: ItemWorld) => createDrizzleJobStore(createDrizzleD1Adapter(world.database.db as never).repository, { jobsTable: tables.jobs, executionsTable: tables.jobExecutions, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(tables.jobs) as never, executions: getTableColumns(tables.jobExecutions) as never } })

/** A clock that runs `ms` ahead, for work that is due later. */
const lateClock = (ms: number) => ({ now: () => new Date(Date.now() + ms), setTimeout: (run: () => void, after: number) => setTimeout(run, after), clearTimeout: (timer: unknown) => { clearTimeout(timer as never) } })

const job: Flow = {
  name: "job",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const raw = itemJobs(world)
    const stored = await raw.enqueue({ requester: WORKER, job: { jobType: "items.make", jobVersion: 1, executionScope: SCOPE, payload: {} }, authority: authorityFor(SCOPE) } as never)
    const registry = createJobRegistry()
    registry.register({
      type: "items.make", version: 1, scope: "tenant", maxAttempts: 5, retryDelayMs: 1_000, retryBackoffMultiplier: 1, timeoutMs: 60_000, decodePayload: (input: unknown) => input as Record<string, unknown>,
      // Longer than a third of the lease, so the lease is renewed while it runs.
      execute: async () => { await sleep(20_000); await makeItem(world); return { success: true } },
    } as never)
    const store = recorder.wrap(raw, { name: "jobs", ports: ["JobStore"] })
    return {
      act: async () => {
        await dispatchDueJobs({ store, registry, workerId: "worker-1", leaseDurationMs: 30_000, claimLimit: 1, requester: WORKER, telemetry: world.telemetry, metrics: world.metrics, tracing: world.tracing })
        const { status } = (await raw.getById({ id: stored.id, requester: WORKER }))!
        return { ok: status === "succeeded", answer: status }
      },
      state: async () => [["work", madeItems(world)], ["job", (await raw.getById({ id: stored.id, requester: WORKER }))!.status === "succeeded"]],
      crash: world.crash,
    }
  },
}
/** Makes the item, unless an earlier run of the same work already did: what at-least-once work must do for itself. */
const makeItem = async (world: ItemWorld): Promise<void> => {
  const repository = world.persistence.repository<Item, string>(ITEM)
  if (await repository.findById(ITEM_ID) === null) await repository.insert({ id: ITEM_ID, tenantId: TENANT, name: "made", owner: "amy", version: 1 })
}
const madeItems = (world: ItemWorld) => world.database.rows("SELECT * FROM items")

const schedule: Flow = {
  name: "schedule firing",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const session = createDrizzleD1Adapter(world.database.db as never).repository
    const raw = createDrizzleScheduleStore(session, { schedulesTable: tables.schedules, columnMap: { schedules: getTableColumns(tables.schedules) as never } })
    await raw.createSchedule({
      requester: WORKER, authority: authorityFor(SCOPE, { actorId: WORKER.actorId }), now: new Date(),
      schedule: { id: "schedule-1", executionScope: SCOPE, jobType: "items.make", jobVersion: 1, payload: {}, cronExpression: "0 0 * * *", timezone: "UTC", overlapPolicy: { type: "skip" }, misfirePolicy: { type: "fire_now" } },
    } as never)
    const scheduleStore = recorder.wrap(raw, { name: "schedules", ports: ["ScheduleStore"] })
    const jobStore = recorder.wrap(itemJobs(world), { name: "jobs", ports: ["JobStore"] })
    // Due since midnight, 15 hours after it was made.
    const lateBy = 20 * 3_600_000
    return {
      act: async () => {
        const result = await materializeDueSchedules({ scheduleStore, jobStore, workerId: "worker-1", now: new Date(Date.now() + lateBy), leaseDurationMs: 30_000, telemetry: world.telemetry, tracing: world.tracing, decodePayload: (input) => input as Record<string, unknown>, renewalClock: lateClock(lateBy) })
        const [row] = world.database.rows("SELECT next_run_at > 1796169600000 AS fired FROM schedules")
        return { ok: result.errors.length === 0 && row!.fired === 1, answer: row!.fired }
      },
      state: () => Promise.resolve([["job", world.database.rows("SELECT job_type, idempotency_key FROM jobs")], ["schedule", world.database.rows("SELECT next_run_at FROM schedules")]]),
      crash: world.crash,
    }
  },
}

const workflow: Flow = {
  name: "workflow step",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const raw = new DrizzleD1WorkflowStore(world.database.binding as never)
    await raw.start({ id: "workflow-1", workflowType: "items.make", workflowVersion: 1, executionScope: SCOPE, initialStep: "make", variables: {}, authority: authorityFor(SCOPE) })
    const registry = createWorkflowRegistry()
    registry.register(defineWorkflow({
      type: "items.make", version: 1, initialStep: "make", decodeVariables: (value) => value as Record<string, unknown>,
      steps: { make: {
        name: "make", datasource: "primary", retry: { maxAttempts: 5, initialDelayMs: 1_000, backoffMultiplier: 1, maxDelayMs: 1_000, jitter: "none" },
        // Longer than a third of the lease, so the lease is renewed while it runs.
        // Any other error fails the workflow at once (docs/spec/workflow.md, "Classification").
        idempotent: true,
        execute: async () => {
          await sleep(20_000)
          try { await makeItem(world) } catch (error) { throw Object.assign(new Error("try again", { cause: error }), { retryable: true }) }
          return { kind: "complete" }
        },
      } },
    }))
    const store = recorder.wrap(raw, { name: "workflows", ports: ["WorkflowStore"] })
    const status = async () => (await raw.get("workflow-1"))!.status
    return {
      act: async () => {
        await dispatchWorkflows({ store, registry, workerId: "worker-1", claimLimit: 1, leaseDurationMs: 30_000, telemetry: world.telemetry, metrics: world.metrics, tracing: world.tracing })
        const now = await status()
        return { ok: now === "succeeded", answer: now }
      },
      state: async () => [["work", madeItems(world)], ["workflow", await status() === "succeeded"]],
      crash: world.crash,
    }
  },
}

const message = () => createEventEnvelope({ messageId: "message-1", eventType: "item.renamed", payloadVersion: 1, occurredAt: new Date(START).toISOString(), scope: SCOPE, correlationId: "corr-amy", producer: { service: "faults" }, provenance: provenanceFor(SCOPE, "amy"), payload: {} })

const outbox: Flow = {
  name: "outbox delivery",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const key: OutboxDeliveryKey = { messageId: "message-1", scopeId: message().scopeId }
    const raw = createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: world.database.binding as never, table: "framework_outbox_delivery_records", encodeKey: (of) => `${of.scopeId}:${of.messageId}` }))
    await raw.append({ envelope: message(), scopeId: key.scopeId, idempotencyKey: "message-1", state: "pending", attempt: 0, claim: null })
    // A receiver that knows the messages it has: delivery is at least once.
    const received = new Set<string>()
    const store = recorder.wrap(raw, { name: "outboxStore", ports: ["OutboxStore"] })
    const publisher = recorder.wrap({ publish: (envelope: EventEnvelope) => { received.add(envelope.messageId); return Promise.resolve() } }, { name: "publisher", ports: ["EventPublisher"] })
    const published = async () => (await raw.get(key))!.state === "published"
    return {
      act: async () => {
        await deliverOutboxMessage({ store, publisher, key, owner: "relay-1", leaseMs: 30_000, metrics: world.metrics, tracing: world.tracing })
        const done = await published()
        return { ok: done, answer: done }
      },
      state: async () => [["received", [...received]], ["record", await published()]],
      crash: world.crash,
    }
  },
}

/** Records whose transition commits with the work done inside it, as on PostgreSQL and MySQL. D1 has no such transaction. */
const transactionalRecords = <K, R>(database: Database, encode: (key: K) => string): AtomicRecordBackend<K, R> => {
  const table = "framework_inbox_records"
  const read = (key: K): R | null => { const row = database.rows(`SELECT record FROM ${table} WHERE record_key = '${encode(key)}'`)[0]; return row === undefined ? null : JSON.parse(row.record as string) as R }
  return {
    transactional: true,
    read: (key) => Promise.resolve(read(key)),
    transact: (key, transition) => database.transaction(async () => {
      const { record, result } = await transition(read(key), new Date(), () => crypto.randomUUID(), {})
      await database.binding.prepare(`INSERT OR REPLACE INTO ${table} (record_key, record) VALUES (?, ?)`).bind(encode(key), JSON.stringify(record)).run()
      return result
    }),
  }
}

const inbox: Flow = {
  name: "inbox consumption",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const envelope = message()
    const key: InboxKey = { messageId: envelope.messageId, scopeId: envelope.scopeId, consumerKey: "items.make" }
    const raw = new FencedInboxStore(transactionalRecords<InboxKey, InboxRecord>(world.database, (of) => `${of.scopeId}:${of.consumerKey}:${of.messageId}`))
    const store = recorder.wrap(raw, { name: "inbox", ports: ["InboxPort"] })
    const processed = async () => (await raw.get(key))?.state === "processed"
    return {
      act: async () => {
        await consumeInboxMessage({
          inbox: store, envelope, owner: "consumer-1", leaseMs: 30_000, tracing: world.tracing,
          consumer: { key: "items.make", definitionVersion: 1, eventType: "item.renamed", acceptedPayloadVersions: [1], authority: "event-provenance", retry: { maxAttempts: 5, delayMs: () => 1_000 }, transaction: { mode: "required" } },
          handle: async () => { await sleep(1_000); await world.persistence.repository<Item, string>(ITEM).insert({ id: ITEM_ID, tenantId: TENANT, name: "made", owner: "amy", version: 1 }) },
        })
        const done = await processed()
        return { ok: done, answer: done }
      },
      state: async () => [["work", madeItems(world)], ["record", await processed()]],
      crash: world.crash,
    }
  },
}

export const workerFlows: readonly Flow[] = [job, schedule, workflow, outbox, inbox]
