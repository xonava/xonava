import { expect } from "vitest"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base"
import { createOpenTelemetryTracing } from "@xonava/adapters/opentelemetry"
import { createEnvelopeFromOutboxRecord, createDurableOutboxRecord, deliverOutboxMessage, type OutboxRecord, type OutboxStore } from "@xonava/core/events"
import { collectQueueMetrics, createJobRegistry, createScheduleFromOperation, dispatchDueJobs, materializeDueSchedules, type JobExecutionContext, type JobStore, type ScheduleStore, type ScheduleWriteStore } from "@xonava/core/execution"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows, workflowChildSignalName, type WorkflowStepContext, type WorkflowStore } from "@xonava/core/workflow"
import { createMutationHandler } from "../../../adapters/src/http/createMutationHandler.js"
import { defineMutation } from "../../../adapters/src/http/defineMutation.js"
import { contractSchema as s } from "../../../adapters/src/openapi/contractSchema.js"
import { defineRouteContract } from "../../../adapters/src/openapi/routeContract.js"
import { withRoute } from "../../../adapters/src/http/__tests__/customReadFixture.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { allowUnrestricted } from "./allowUnrestricted.js"

export interface TraceEndToEndHarness {
  /** The provider the request's operation runs against: transactional (PostgreSQL, MySQL) or the D1 batch shape. */
  readonly persistence: PersistenceProvider
  readonly shape: "transaction" | "atomic-batch"
  /** The outbox records the operation committed (the deployment's outbox table or the batch plan). */
  readonly committed: OutboxRecord[]
  readonly deliveryStore: OutboxStore
  readonly jobStore: JobStore
  readonly workflowStore: WorkflowStore
  readonly scheduleStore: ScheduleStore & ScheduleWriteStore
}

const INCOMING_TRACE = "0af7651916cd43dd8448eb211c80319c"
const INCOMING_SPAN = "b7ad6b7169203331"
const requester = { scope: "platform", actorId: "trace-worker" } as const
const noRetry = { maxAttempts: 1, initialDelayMs: 10, backoffMultiplier: 2, maxDelayMs: 100, jitter: "none" } as const

/**
 * One trace through the real stores: a trusted HTTP request, its operation, the outbox delivery, the job the consumer
 * enqueues, the workflow that job starts, the child workflow and the delayed job its step starts, and a schedule the
 * request created, whose occurrence starts its own trace.
 */
export async function assertTraceFromRequestToScheduledChildJob(harness: TraceEndToEndHarness, prefix: string): Promise<void> {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  const tracing = createOpenTelemetryTracing(provider.getTracer("integration"))
  const names = { job: `${prefix}.job`, child: `${prefix}.child-job`, scheduled: `${prefix}.scheduled`, parent: `${prefix}.parent`, spawned: `${prefix}.spawned`, parentId: `${prefix}-parent` }
  const jobs = new Map<string, JobExecutionContext>()
  const steps: WorkflowStepContext[] = []
  const registry = createJobRegistry()
  const register = (type: string, work?: (context: JobExecutionContext) => Promise<void>) => registry.register({
    type, version: 1, scope: "platform", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1,
    decodePayload: (input) => input as Record<string, unknown>,
    execute: async (context) => { jobs.set(type, context); await work?.(context); return { success: true } },
  })
  let authority: Parameters<JobStore["enqueue"]>[0]["authority"]
  register(names.job, async (context) => {
    await harness.workflowStore.start({ id: names.parentId, workflowType: names.parent, workflowVersion: 1, executionScope: context.executionScope as never, initialStep: "spawn", variables: {}, authority: authority!, ...(context.traceContext === undefined ? {} : { traceContext: context.traceContext }) })
  })
  register(names.child)
  register(names.scheduled)

  // 1. The request. Its caller is trusted, so its traceparent is the parent.
  const scheduleId = `${prefix}-schedule`
  const event = `${prefix}.placed`
  const work = async (operation: { captureExecutionAuthority: (args: { definitionVersion: number }) => NonNullable<typeof authority>; request?: unknown; operationId: string; services: unknown }, add: (record: unknown) => void) => {
    authority = operation.captureExecutionAuthority({ definitionVersion: 1 })
    const request = operation.request as { scope: never; scopeId: string; authority: { correlationId: string } }
    add(createDurableOutboxRecord({ type: event, version: 1, scope: request.scope, scopeId: request.scopeId as never, aggregateType: "order", aggregateId: `${prefix}-order`, payload: {}, idempotencyKey: `${prefix}-key`, producer: { service: "trace-test" }, correlationId: request.authority.correlationId, provenance: authority!.provenance }))
    await createScheduleFromOperation({ operation: operation as never, store: harness.scheduleStore, jobs: registry, schedule: { id: scheduleId, jobType: names.scheduled, jobVersion: 1, payload: {}, cronExpression: "*/5 * * * *" } })
  }
  const definition = harness.shape === "transaction"
    ? { key: "test.create", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id"), atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: Parameters<typeof work>[0] & { addDurableEffect: (entry: unknown) => void } }) => { await work(operation, (record) => operation.addDurableEffect({ name: "placed", outbox: record })); return { ok: true } } }
    : { key: "test.create", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id"), atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: async ({ operation }: { operation: Parameters<typeof work>[0] & { addOutboxRecord: (record: unknown) => void } }) => { await work(operation, (record) => operation.addOutboxRecord(record)); return { commands: [], result: { ok: true } } } }
  const contract = defineRouteContract({ operationId: "createItem", method: "POST", path: "/items", body: s.object({}), output: s.object({ ok: s.boolean() }), successStatus: 200, idempotency: "forbidden" })
  const mutation = defineMutation({ contract, moduleKey: prefix, action: "create", skipCapabilityCheck: true, operation: definition as never, toInput: () => ({}) })
  const handler = createMutationHandler(withRoute({
    adapterDeps: { tracing, trustIncomingTrace: () => true, assertValidCsrf: () => undefined, resolveAbacBundle: async () => allowAllAbacBundle(prefix), resolveModuleAuthorizationFacts: allowAllModuleFacts },
    requestNormalization: canonicalRequestNormalization(),
    scope: { scope: "platform" },
    runtimeCapabilities: { deferredExecution: false, cache: false },
    createPersistence: () => harness.persistence,
    ...(harness.shape === "transaction" ? { outboxSinkFactory: () => ({ append: async (record: OutboxRecord) => { harness.committed.push(record) } }) as never } : {}),
    getCacheAdapter: () => Promise.reject(new Error("no cache is configured")),
  }, contract, { operationKey: "test.create", mutation: { allowed: true } }), mutation)
  const response = await handler(new Request("https://trace.test/items", { method: "POST", body: "{}", headers: { "content-type": "application/json", traceparent: `00-${INCOMING_TRACE}-${INCOMING_SPAN}-01` } }))
  expect(response.status, await response.clone().text()).toBe(200)

  // 2. The relay delivers it; the consumer enqueues a job in the envelope's trace.
  const record = harness.committed.find((item) => item.type === event)!
  const envelope = createEnvelopeFromOutboxRecord({ ...record, id: `${prefix}-message`, occurredAt: new Date() } as OutboxRecord)
  await harness.deliveryStore.append({ envelope, scopeId: record.scopeId!, idempotencyKey: `${prefix}-key`, state: "pending", attempt: 0, claim: null })
  const delivered = await deliverOutboxMessage({
    store: harness.deliveryStore, key: { messageId: envelope.messageId, scopeId: record.scopeId! }, owner: "trace-relay", leaseMs: 5_000, tracing,
    publisher: { publish: async (published) => { await harness.jobStore.enqueue({ requester, job: { executionScope: published.scope as never, jobType: names.job, jobVersion: 1, payload: {}, runAt: new Date(Date.now() - 1_000), traceContext: published.traceContext! }, authority: authority! }) } },
  })
  expect(delivered.outcome).toBe("published")

  // 3. The job starts a workflow; its step starts a child workflow and a delayed job; the child's result resumes it.
  const workflows = createWorkflowRegistry()
  workflows.register(defineWorkflow({
    type: names.parent, version: 1, initialStep: "spawn", decodeVariables: (value) => value as Record<string, unknown>,
    steps: { spawn: { name: "spawn", datasource: "primary", retry: noRetry, execute: async (context) => {
      steps.push(context)
      if (context.childResult) return { kind: "complete" }
      await harness.jobStore.enqueue({ requester, job: { executionScope: context.executionScope as never, jobType: names.child, jobVersion: 1, payload: {}, runAt: new Date(Date.now() - 1_000), ...(context.traceContext === undefined ? {} : { traceContext: context.traceContext }) }, authority: authority! })
      return { kind: "wait", signal: workflowChildSignalName("c1"), children: [{ key: "c1", workflowType: names.spawned, workflowVersion: 1, variables: {} }] }
    } } },
  }))
  workflows.register(defineWorkflow({
    type: names.spawned, version: 1, initialStep: "only", decodeVariables: (value) => value as Record<string, unknown>,
    steps: { only: { name: "only", datasource: "primary", retry: noRetry, execute: async (context) => { steps.push(context); return { kind: "complete" } } } },
  }))
  const runJobs = () => dispatchDueJobs({ store: harness.jobStore, registry, workerId: `${prefix}-jobs`, leaseDurationMs: 30_000, claimLimit: 10, requester, tracing })
  const runSteps = () => dispatchWorkflows({ store: harness.workflowStore, registry: workflows, workerId: `${prefix}-flows`, claimLimit: 10, leaseDurationMs: 30_000, childWorkflows: {}, tracing })
  await runJobs()
  for (let tick = 0; tick < 4; tick++) await runSteps()
  await runJobs()
  expect(await harness.workflowStore.get(names.parentId)).toMatchObject({ status: "succeeded" })

  // 4. The schedule's occurrence is its own trace.
  await materializeDueSchedules({ scheduleStore: harness.scheduleStore, jobStore: harness.jobStore, workerId: `${prefix}-schedules`, now: new Date(Date.now() + 11 * 60_000), decodePayload: (input) => input as Record<string, unknown>, tracing })
  const [scheduledJob] = await harness.jobStore.findPending({ requester, jobType: names.scheduled })
  await dispatchDueJobs({ store: harness.jobStore, registry, workerId: `${prefix}-scheduled`, leaseDurationMs: 30_000, claimLimit: 10, requester, tracing, clock: { now: () => new Date(Date.now() + 12 * 60_000), sleep: (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); signal?.addEventListener("abort", () => { clearTimeout(timer); resolve() }) }) } as never })

  const spans = exporter.getFinishedSpans()
  const idOf = (span: ReadableSpan) => span.spanContext().spanId
  const named = (name: string) => spans.filter((span) => span.name === name)
  const only = (found: ReadableSpan[]) => { expect(found).toHaveLength(1); return found[0]! }
  const jobSpan = (type: string) => only(named("xonava.job.run").filter((span) => span.attributes["xonava.job.type"] === type))
  const stepSpans = (type: string) => named("xonava.workflow.step").filter((span) => span.attributes["xonava.workflow.type"] === type)

  const http = only(named("xonava.http.request"))
  expect(http.spanContext().traceId).toBe(INCOMING_TRACE)
  expect(http.parentSpanContext?.spanId).toBe(INCOMING_SPAN)
  expect(http.attributes).toEqual({ "xonava.http.method": "POST", "xonava.http.route": "test.create", "xonava.http.status_code": 200, "xonava.outcome": "ok" })
  const operation = only(named("xonava.operation"))
  expect(operation.parentSpanContext?.spanId).toBe(idOf(http))
  const deliver = only(named("xonava.outbox.deliver"))
  expect(deliver.parentSpanContext?.spanId).toBe(record.traceContext!.traceparent.split("-")[2])
  // The consumer passed the envelope's context on, so the job continues the appending span.
  expect(jobSpan(names.job).parentSpanContext?.spanId).toBe(record.traceContext!.traceparent.split("-")[2])
  const parentSteps = stepSpans(names.parent)
  expect(parentSteps).toHaveLength(2)
  for (const step of parentSteps) expect(step.parentSpanContext?.spanId).toBe(idOf(jobSpan(names.job)))
  const first = parentSteps[0]!
  expect(stepSpans(names.spawned)[0]!.parentSpanContext?.spanId).toBe(idOf(first))
  expect(jobSpan(names.child).parentSpanContext?.spanId).toBe(idOf(first))
  for (const span of [operation, deliver, jobSpan(names.job), ...parentSteps, ...stepSpans(names.spawned), jobSpan(names.child)]) expect(span.spanContext().traceId).toBe(INCOMING_TRACE)

  // What the stores hold is what was read back, and it is not part of the authority.
  const storedChild = (await harness.jobStore.getById({ id: jobs.get(names.child)!.jobId, requester }))!
  expect(storedChild.traceContext?.traceparent.split("-").slice(1, 3)).toEqual([INCOMING_TRACE, idOf(first)])
  expect(JSON.stringify(storedChild.authority)).not.toContain("traceparent")
  expect((await harness.workflowStore.get(names.parentId))!.traceContext?.traceparent.split("-")[2]).toBe(idOf(jobSpan(names.job)))

  const schedule = only(named("xonava.schedule.run"))
  expect(scheduledJob!.traceContext?.traceparent.split("-")[2]).toBe(idOf(schedule))
  expect(jobSpan(names.scheduled).parentSpanContext?.spanId).toBe(idOf(schedule))
  expect(schedule.spanContext().traceId).not.toBe(INCOMING_TRACE)
  // No request data in any span.
  const serialized = JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events })))
  for (const secret of [`${prefix}-order`, `${prefix}-key`, scheduleId, names.parentId, "actor-1", "trace.test"]) expect(serialized).not.toContain(secret)

  // Queue metrics over what now waits in the same stores: due items only, oldest first, claimed ones excluded.
  const measured: [string, number, Record<string, string>][] = []
  const metrics = { record: (metric: { name: string }, value: number, labels: Record<string, string>) => { measured.push([metric.name, value, { ...labels }]) } }
  const queues = { metrics, jobs: { store: harness.jobStore, requester }, workflows: { store: harness.workflowStore }, outbox: { store: harness.deliveryStore } }
  expect(await collectQueueMetrics(queues)).toEqual({ jobs: { depth: 0, oldestDueAt: null }, workflows: { depth: 0, oldestDueAt: null }, outbox: { depth: 0, oldestDueAt: null } })
  const now = Date.now()
  const due = [new Date(now - 60_000), new Date(now - 30_000), new Date(now + 3_600_000)]
  for (const runAt of due) await harness.jobStore.enqueue({ requester, job: { executionScope: { kind: "platform", platformKey: "test" } as never, jobType: names.child, jobVersion: 1, payload: {}, runAt }, authority: authority! })
  for (const id of ["a", "b"]) await harness.workflowStore.start({ id: `${prefix}-wait-${id}`, workflowType: names.spawned, workflowVersion: 1, executionScope: { kind: "platform", platformKey: "test" } as never, initialStep: "only", variables: {} })
  await harness.deliveryStore.append({ envelope: createEnvelopeFromOutboxRecord({ ...record, id: `${prefix}-second`, occurredAt: new Date(now - 45_000) } as OutboxRecord), scopeId: record.scopeId!, idempotencyKey: `${prefix}-second`, state: "pending", attempt: 0, claim: null })
  const waiting = await collectQueueMetrics(queues)
  expect(waiting.jobs!.depth).toBe(2)
  expect(Math.abs(waiting.jobs!.oldestDueAt!.getTime() - due[0]!.getTime())).toBeLessThan(1_000)
  expect(waiting.workflows!.depth).toBe(2)
  expect(Math.abs(waiting.workflows!.oldestDueAt!.getTime() - now)).toBeLessThan(60_000)
  expect(waiting.outbox).toEqual({ depth: 1, oldestDueAt: new Date(now - 45_000) })
  expect((await collectQueueMetrics({ ...queues, limit: 1 })).jobs!.depth).toBe(1)
  expect(measured.filter(([name]) => name === "xonava.queue.depth").length).toBe(9)
  await harness.workflowStore.claimDue({ workerId: `${prefix}-holder`, limit: 1, leaseDurationMs: 60_000 })
  expect((await collectQueueMetrics(queues)).workflows!.depth).toBe(1)
}
