import { describe, expect, it } from "vitest"
import { runOperation, runOperationDetailed } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import { ForbiddenError, ValidationError, createAnonymousPrincipal, encodeExecutionScopeId, type DurableAuthorityProvenanceV1, type Principal, type RequestContext } from "../../domain"
import type { InteractiveTransactionProvider } from "../../persistence/provider"
import type { RuntimeCapabilities } from "../../bootstrap/runtimeCapabilities"
import { createDurableOutboxRecord, type OutboxRecord } from "../../events/durability/outbox"
import { createEnvelopeFromOutboxRecord } from "../../events/durability/outboxEnvelope"
import { SPAN_ATTRIBUTES, SPAN_NAMES, parseTraceContext, type TracingPort } from "../../telemetry/tracing"
import { createRecordingTracing } from "../../telemetry/__tests__/recordingTracing"

const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })

const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 }
const runtimeCapabilities: RuntimeCapabilities = { deferredExecution: true, cache: true }
const allow = { authorize: async () => ({ allowed: true }) }
const fixedNow = new Date("2026-09-10T00:00:00.000Z")

// Distinctive request data: none of it may ever appear in a span.
const MARKER_TENANT = "tenant-MARKER-7f3a"
const MARKER_ACTOR = "actor-MARKER-91bc"
const MARKER_INPUT = "input-MARKER-55de"
const MARKER_IDEM = "idem-MARKER-0a1b"
const MARKER_AGGREGATE = "aggregate-MARKER-c4d2"
const MARKER_MESSAGE = "message-MARKER-e8f9"
const MARKERS = [MARKER_TENANT, MARKER_ACTOR, MARKER_INPUT, MARKER_IDEM, MARKER_AGGREGATE, MARKER_MESSAGE, "request-MARKER", "correlation-MARKER"]

function provider(failTransaction?: Error): InteractiveTransactionProvider {
  const self: InteractiveTransactionProvider = {
    dialect: "memory",
    capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: () => { throw new Error("not used") },
    runInTransaction: (async (work: (scoped: InteractiveTransactionProvider) => Promise<unknown>) => { const result = await work(self); if (failTransaction) throw failTransaction; return result }) as InteractiveTransactionProvider["runInTransaction"],
  }
  return self
}

function requestContext(): RequestContext {
  const actor: Principal = { id: MARKER_ACTOR, kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
  const scope = { kind: "tenant", tenantId: MARKER_TENANT } as const
  const scopeId = encodeExecutionScopeId(scope)
  const authority = { identity: { actor, subject: actor }, correlationId: "correlation-MARKER", grant: { grantId: "g", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "p", reason: "r", issuedAt: "2026-09-10T00:00:00.000Z", policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } }
  return { requestId: "request-MARKER", correlationId: "correlation-MARKER", identity: { actor, subject: actor }, scope, scopeId, authority, route: { routeKey: "r", definitionVersion: 1, operationKey: "orders.place" }, signal: new AbortController().signal } as never
}

function durableRecord(): ReturnType<typeof createDurableOutboxRecord> {
  const scope = { kind: "tenant", tenantId: MARKER_TENANT } as const
  const scopeId = encodeExecutionScopeId(scope)
  const request = requestContext()
  const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor: request.identity.actor, subject: request.identity.subject, source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-09-10T00:00:00.000Z", correlationId: "correlation-MARKER" } as unknown as DurableAuthorityProvenanceV1
  return createDurableOutboxRecord({ type: "order.placed", version: 1, scope, scopeId, aggregateType: "order", aggregateId: MARKER_AGGREGATE, payload: { note: MARKER_MESSAGE }, idempotencyKey: MARKER_IDEM, producer: { service: "orders" }, correlationId: "correlation-MARKER", provenance })
}

function environment(overrides: Record<string, unknown> = {}) {
  const appended: OutboxRecord[] = []
  const env = createOperationContext({
    persistence: provider(),
    runtimeCapabilities,
    request: requestContext(),
    clock: { now: () => fixedNow },
    idGenerator: () => "id-1",
    outboxSinkFactory: { create: () => ({ append: async (record: OutboxRecord) => { appended.push(record) } }) },
    ...overrides,
  } as never)
  return { env, appended }
}

function mutation(extra: Record<string, unknown> = {}): never {
  return {
    key: "orders.place", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
    atomicity: { kind: "standard", mode: "required" },
    execute: async ({ operation }: { operation: { addDurableEffect: (entry: { name: string; outbox: unknown }) => void } }) => { operation.addDurableEffect({ name: "publish", outbox: durableRecord() }); return { ok: true } },
    ...extra,
  } as never
}

describe("outbox batch staging", () => {
  const twoRecords = (): never => mutation({
    audit: { action: "orders.place", resourceType: "order", resolveResourceId: () => "res", auditGuarantee: "durable" },
  })

  it("hands every record of the operation to appendMany in one call, in append order, with a traced span each", async () => {
    const tracing = createRecordingTracing()
    const calls: OutboxRecord[][] = []
    const single: OutboxRecord[] = []
    const sink = { append: async (record: OutboxRecord) => { single.push(record) }, appendMany: async (records: readonly OutboxRecord[]) => { calls.push([...records]) } }
    const { env } = environment({ tracing, auditSinkFactory: undefined, outboxSinkFactory: { create: () => sink } })
    await runOperation({ operation: env, definition: twoRecords(), input: {} })
    expect(single).toEqual([])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.map((record) => record.type)).toEqual(["order.placed", "framework.audit.write"])
    const spans = tracing.byName(SPAN_NAMES.outboxAppend)
    expect(spans).toHaveLength(2)
    expect(spans.every((span) => span.ended && span.status === "ok")).toBe(true)
    expect(calls[0]![0]!.traceContext).toEqual({ traceparent: `00-${spans[0]!.traceId}-${spans[0]!.spanId}-01` })
    expect(calls[0]![1]!.traceContext).toBeUndefined()
  })

  it("matches the per-record path: same records reach the sink and the failure is rethrown with every span errored", async () => {
    const viaAppend = environment({ auditSinkFactory: undefined })
    await runOperation({ operation: viaAppend.env, definition: twoRecords(), input: {} })
    const batched: OutboxRecord[] = []
    const viaBatch = environment({ auditSinkFactory: undefined, outboxSinkFactory: { create: () => ({ append: async () => undefined, appendMany: async (records: readonly OutboxRecord[]) => { batched.push(...records) } }) } })
    await runOperation({ operation: viaBatch.env, definition: twoRecords(), input: {} })
    expect(batched).toEqual(viaAppend.appended)

    const tracing = createRecordingTracing()
    const failing = environment({ tracing, auditSinkFactory: undefined, outboxSinkFactory: { create: () => ({ append: async () => undefined, appendMany: async () => { throw new Error("batch refused") } }) } })
    await expect(runOperation({ operation: failing.env, definition: twoRecords(), input: {} })).rejects.toThrow("batch refused")
    expect(tracing.byName(SPAN_NAMES.outboxAppend).map((span) => span.status)).toEqual(["error", "error"])
  })
})

describe("operation spans", () => {
  it("builds operation > transaction > (authorize, outbox append) for a mutation with an outbox append", async () => {
    const tracing = createRecordingTracing()
    const { env, appended } = environment({ tracing })
    await expect(runOperation({ operation: env, definition: mutation(), input: { secret: MARKER_INPUT } })).resolves.toEqual({ ok: true })
    const [operation, transaction, authorize, append] = tracing.spans
    expect(tracing.spans.map((span) => span.name)).toEqual([SPAN_NAMES.operation, SPAN_NAMES.transaction, SPAN_NAMES.authorize, SPAN_NAMES.outboxAppend])
    expect(operation!.parentSpanId).toBeUndefined()
    expect(transaction!.parentSpanId).toBe(operation!.spanId)
    expect(authorize!.parentSpanId).toBe(transaction!.spanId)
    expect(append!.parentSpanId).toBe(transaction!.spanId)
    expect(new Set(tracing.spans.map((span) => span.traceId)).size).toBe(1)
    expect(tracing.spans.every((span) => span.ended && span.status === "ok")).toBe(true)
    expect(operation).toMatchObject({ kind: "internal", attributes: { [SPAN_ATTRIBUTES.operationKey]: "orders.place", [SPAN_ATTRIBUTES.operationKind]: "mutation", [SPAN_ATTRIBUTES.dialect]: "memory", [SPAN_ATTRIBUTES.outcome]: "ok" } })
    expect(transaction!.attributes).toMatchObject({ [SPAN_ATTRIBUTES.operationKey]: "orders.place", [SPAN_ATTRIBUTES.dialect]: "memory" })
    expect(append).toMatchObject({ kind: "producer", attributes: { [SPAN_ATTRIBUTES.outboxEventType]: "order.placed", [SPAN_ATTRIBUTES.outcome]: "ok" } })
    expect(appended).toHaveLength(1)
  })

  it("injects the append span's context into the record and carries it onto the envelope", async () => {
    const tracing = createRecordingTracing()
    const { env, appended } = environment({ tracing })
    await runOperation({ operation: env, definition: mutation(), input: {} })
    const append = tracing.byName(SPAN_NAMES.outboxAppend)[0]!
    expect(appended[0]!.traceContext).toEqual({ traceparent: `00-${append.traceId}-${append.spanId}-01` })
    expect(createEnvelopeFromOutboxRecord(appended[0]!).traceContext).toEqual(appended[0]!.traceContext)
  })

  it("does not inject into an internal (audit) record, and keeps a context the caller already set", async () => {
    const tracing = createRecordingTracing()
    const { env, appended } = environment({ tracing, auditSinkFactory: undefined })
    const preset = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }
    await runOperation({
      operation: env,
      definition: mutation({
        audit: { action: "orders.place", resourceType: "order", resolveResourceId: () => "res", auditGuarantee: "durable" },
        execute: async ({ operation }: { operation: { addDurableEffect: (entry: { name: string; outbox: unknown }) => void } }) => { operation.addDurableEffect({ name: "publish", outbox: { ...durableRecord(), traceContext: preset } }); return { ok: true } },
      }),
      input: {},
    })
    const internal = appended.find((record) => record.kind === "internal")
    expect(internal).toBeDefined()
    expect(internal!.traceContext).toBeUndefined()
    expect(appended.find((record) => record.kind !== "internal")!.traceContext).toEqual(preset)
    // Both appends are traced; the internal one by its event type only.
    expect(tracing.byName(SPAN_NAMES.outboxAppend).map((span) => span.attributes[SPAN_ATTRIBUTES.outboxEventType])).toEqual(["order.placed", "framework.audit.write"])
  })

  it("records a failed operation as an error with the framework code and class only", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    const failure = new ValidationError(`bad input ${MARKER_INPUT}`)
    await expect(runOperation({ operation: env, definition: mutation({ execute: async () => { throw failure } }), input: {} })).rejects.toBe(failure)
    const operation = tracing.byName(SPAN_NAMES.operation)[0]!
    const transaction = tracing.byName(SPAN_NAMES.transaction)[0]!
    for (const span of [operation, transaction]) {
      expect(span).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.outcome]: "error", [SPAN_ATTRIBUTES.errorCode]: "VALIDATION_ERROR", [SPAN_ATTRIBUTES.errorClass]: "ValidationError" }, errors: [{ code: "VALIDATION_ERROR", className: "ValidationError" }] })
    }
    expect(JSON.stringify(tracing.spans)).not.toContain(MARKER_INPUT)
  })

  it("records a denied authorization on the authorize span as a completed evaluation and the operation as forbidden", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    await expect(runOperation({ operation: env, definition: mutation({ authorization: { authorize: async () => ({ allowed: false, reason: MARKER_ACTOR }) } }), input: {} })).rejects.toBeInstanceOf(ForbiddenError)
    expect(tracing.byName(SPAN_NAMES.authorize)[0]).toMatchObject({ status: "ok" })
    expect(tracing.byName(SPAN_NAMES.operation)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "FORBIDDEN" } })
    expect(JSON.stringify(tracing.spans)).not.toContain(MARKER_ACTOR)
  })

  it("records an authorizer that throws as an error on the authorize span", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    await expect(runOperation({ operation: env, definition: mutation({ authorization: { authorize: async () => { throw new TypeError("boom") } } }), input: {} })).rejects.toThrow("boom")
    expect(tracing.byName(SPAN_NAMES.authorize)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "UNKNOWN", [SPAN_ATTRIBUTES.errorClass]: "TypeError" } })
  })

  it("starts no authorize span for an operation without authorization", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    await runOperation({ operation: env, definition: { key: "orders.place", kind: "read", exposure: "public", execute: async () => 1 } as never, input: {} })
    expect(tracing.spans.map((span) => span.name)).toEqual([SPAN_NAMES.operation])
    expect(tracing.spans[0]!.attributes[SPAN_ATTRIBUTES.operationKind]).toBe("read")
  })

  it("traces a read's read-only transaction and the failure of a transaction that rolls back at commit", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing, persistence: provider(new ValidationError("commit failed")) })
    await expect(runOperation({ operation: env, definition: mutation(), input: {} })).rejects.toBeInstanceOf(ValidationError)
    expect(tracing.byName(SPAN_NAMES.transaction)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "VALIDATION_ERROR" } })
    expect(tracing.byName(SPAN_NAMES.operation)[0]).toMatchObject({ status: "error" })
  })

  it("makes a nested operation a child of its parent's operation span", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    const child = { key: "orders.audit", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => "child" }
    await runOperation({ operation: env, definition: mutation({ execute: async ({ operation }: { operation: { invoke: (definition: unknown, input: unknown) => Promise<unknown> } }) => operation.invoke(child, {}) }), input: {} })
    const operations = tracing.byName(SPAN_NAMES.operation)
    expect(operations).toHaveLength(2)
    expect(operations[1]!.parentSpanId).toBe(operations[0]!.spanId)
    expect(operations[1]!.attributes[SPAN_ATTRIBUTES.operationKey]).toBe("orders.audit")
    expect(new Set(tracing.spans.map((span) => span.traceId)).size).toBe(1)
  })

  it("ends a post-commit effect failure's operation span as ok: the operation committed", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    const outcome = await runOperationDetailed({ operation: env, definition: mutation({ afterCommit: async () => { throw new Error("late") } }), input: {} })
    expect(outcome.committed).toBe(true)
    expect(tracing.byName(SPAN_NAMES.operation)[0]).toMatchObject({ status: "ok", attributes: { [SPAN_ATTRIBUTES.outcome]: "ok" } })
  })
})

describe("attribute allowlist on real runs", () => {
  it("never puts ids, tenants, actors, inputs, idempotency keys or messages in any span name, attribute or error", async () => {
    const tracing = createRecordingTracing()
    const { env } = environment({ tracing })
    await runOperation({ operation: env, definition: mutation(), input: { secret: MARKER_INPUT } })
    await expect(runOperation({ operation: env, definition: mutation({ execute: async () => { throw new ValidationError(`${MARKER_INPUT} ${MARKER_TENANT}`) } }), input: { secret: MARKER_INPUT } })).rejects.toThrow()
    const serialized = JSON.stringify(tracing.spans)
    for (const secret of MARKERS) expect(serialized).not.toContain(secret)
    const allowed = new Set<string>(Object.values(SPAN_ATTRIBUTES))
    for (const span of tracing.spans) {
      expect(Object.values(SPAN_NAMES)).toContain(span.name)
      for (const key of Object.keys(span.attributes)) expect(allowed.has(key)).toBe(true)
    }
  })
})

describe("telemetry failures never affect business outcomes", () => {
  const throwing: TracingPort = {
    startSpan: () => { throw new Error("tracer down") },
    inject: () => { throw new Error("tracer down") },
    extract: () => { throw new Error("tracer down") },
  }

  it("returns the same result and appends the same record when the tracer throws everywhere", async () => {
    const plain = environment()
    const traced = environment({ tracing: throwing })
    const expected = await runOperationDetailed({ operation: plain.env, definition: mutation(), input: {} })
    const actual = await runOperationDetailed({ operation: traced.env, definition: mutation(), input: {} })
    expect(actual).toEqual(expected)
    expect(traced.appended).toEqual(plain.appended)
    expect(traced.appended[0]!.traceContext).toBeUndefined()
  })

  it("keeps a failing operation's own error when the tracer throws", async () => {
    const { env } = environment({ tracing: throwing })
    const failure = new ValidationError("business failure")
    await expect(runOperation({ operation: env, definition: mutation({ execute: async () => { throw failure } }), input: {} })).rejects.toBe(failure)
  })

  it("survives a tracer whose spans throw on every call", async () => {
    const hostileSpan = { setAttribute: () => { throw new Error("x") }, recordError: () => { throw new Error("x") }, end: () => { throw new Error("x") } }
    const tracer: TracingPort = { startSpan: () => hostileSpan, inject: () => { throw new Error("x") }, extract: () => undefined }
    const { env } = environment({ tracing: tracer })
    await expect(runOperation({ operation: env, definition: mutation(), input: {} })).resolves.toEqual({ ok: true })
  })

  it("contains a throwing tracer given through pre-built services as well", async () => {
    const { env } = environment({ services: { clock: { now: () => fixedNow }, idGenerator: () => "id-1", telemetry: { emit() {} }, tracing: throwing } })
    await expect(runOperation({ operation: env, definition: mutation(), input: {} })).resolves.toEqual({ ok: true })
  })
})

describe("without a tracer", () => {
  it("is a no-op: no field is added to appended records and nothing is injected", async () => {
    const { env, appended } = environment()
    await expect(runOperation({ operation: env, definition: mutation(), input: {} })).resolves.toEqual({ ok: true })
    expect(appended).toHaveLength(1)
    expect("traceContext" in appended[0]!).toBe(false)
    expect(parseTraceContext(appended[0]!.traceContext)).toBeUndefined()
  })
})

describe("atomic-batch operations", () => {
  it("carry the operation span's context on durable outbox records, and none on internal ones", async () => {
    const tracing = createRecordingTracing()
    const plans: Array<{ items: Array<{ kind: string; record?: OutboxRecord }> }> = []
    const batchProvider = {
      dialect: "memory",
      capabilities: { ...capabilities, interactiveTransactions: false, atomicBatch: true },
      repository: () => { throw new Error("not used") },
      executeAtomicBatch: async (plan: { items: Array<{ kind: string; record?: OutboxRecord }> }) => { plans.push(plan); return plan.items.map((item) => ({ kind: item.kind, result: item })) },
    }
    const { env } = environment({ tracing, persistence: batchProvider })
    const internal = { kind: "internal", type: "framework.audit.write", version: 1, scope: requestContext().scope, scopeId: requestContext().scopeId, aggregateType: "a", aggregateId: "a", payload: {}, idempotencyKey: "i" }
    await runOperation({
      operation: env,
      definition: {
        key: "orders.place", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "atomic-batch" },
        prepare: ({ operation }: { operation: { addOutboxRecord: (record: unknown) => void } }) => { operation.addOutboxRecord(durableRecord()); operation.addOutboxRecord(internal); return { commands: ["c"], result: { ok: true } } },
      } as never,
      input: {},
    })
    const records = plans[0]!.items.filter((item) => item.kind === "outbox").map((item) => item.record!)
    const operationSpan = tracing.byName(SPAN_NAMES.operation)[0]!
    expect(records).toHaveLength(2)
    expect(records[0]!.traceContext).toEqual({ traceparent: `00-${operationSpan.traceId}-${operationSpan.spanId}-01` })
    expect(records[1]!.traceContext).toBeUndefined()
  })

  it("add nothing without a tracer", async () => {
    const plans: Array<{ items: Array<{ kind: string; record?: OutboxRecord }> }> = []
    const batchProvider = {
      dialect: "memory", capabilities: { ...capabilities, interactiveTransactions: false, atomicBatch: true }, repository: () => { throw new Error("not used") },
      executeAtomicBatch: async (plan: { items: Array<{ kind: string; record?: OutboxRecord }> }) => { plans.push(plan); return plan.items.map((item) => ({ kind: item.kind, result: item })) },
    }
    const { env } = environment({ persistence: batchProvider })
    await runOperation({ operation: env, definition: { key: "orders.place", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "atomic-batch" }, prepare: ({ operation }: { operation: { addOutboxRecord: (record: unknown) => void } }) => { operation.addOutboxRecord(durableRecord()); return { commands: [], result: {} } } } as never, input: {} })
    expect("traceContext" in plans[0]!.items.find((item) => item.kind === "outbox")!.record!).toBe(false)
  })
})

describe("operation metrics", () => {
  it("records the duration by operation key and outcome", async () => {
    const records: [string, Record<string, string>][] = []
    const metrics = { record: (metric: { name: string }, _value: number, labels: Record<string, string>) => { records.push([metric.name, { ...labels }]) } }
    const { env } = environment({ metrics, auditSinkFactory: undefined })
    await runOperation({ operation: env, definition: mutation(), input: {} })
    await expect(runOperation({ operation: env, definition: mutation({ execute: async () => { throw new ValidationError("no") } }), input: {} })).rejects.toThrow("no")
    expect(records).toEqual([
      ["xonava.operation.duration", { "xonava.operation.key": "orders.place", "xonava.outcome": "ok" }],
      ["xonava.operation.duration", { "xonava.operation.key": "orders.place", "xonava.outcome": "error" }],
    ])
    expect(JSON.stringify(records)).not.toContain("MARKER")
  })
})
