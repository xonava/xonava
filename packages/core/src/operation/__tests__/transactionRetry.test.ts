import { describe, expect, it } from "vitest"
import { runOperation } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import { createExecutionDeadline } from "../deadline"
import { ConfigurationError, ConflictError, FrameworkCoreError, PersistenceError, RetryablePersistenceError, TimeoutError, TransactionRolledBackError, type PersistenceFailureClassification } from "../../domain/errors"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import type { OperationDefinition, StandardAtomicity, StandardMutationOperationDefinition, StandardReadOperationDefinition } from "../operationDefinition"
import type { TransactionRetryConfig } from "../transactionRetry"
import type { TimerClock } from "../../kernel/clock"
import type { CommitMarkerEntry } from "../operationEffectCollector"
import { createOperationInvoker } from "../operationInvoker"

// These tests exercise pipeline mechanics, not mutation authority: their authorizers allow without a plan, so
// they opt out of the strict default (strict authority is covered by mutationAuthorityPlan.test.ts).
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, strictEffectTyping: false, ...args })

const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true }
const runtimeCapabilities = { deferredExecution: true } as never
const allow = { authorize: async () => ({ allowed: true }) }
const scope = { kind: "platform", platformKey: "test" } as const
const scopeId = "fscope:v1:eyJraW5kIjoicGxhdGZvcm0iLCJwbGF0Zm9ybUtleSI6InRlc3QifQ" as never

const deadlock = (message = "deadlock") => new RetryablePersistenceError(message, undefined, "deadlock")
const retry = (overrides: Partial<TransactionRetryConfig> = {}): TransactionRetryConfig => ({ maxAttempts: 3, on: ["deadlock", "serialization_failure"], backoff: { initialMs: 0, maxMs: 0, jitter: "none" }, ...overrides })
const atomicity = (retryConfig: TransactionRetryConfig | undefined = retry()): StandardAtomicity & { mode: "required" } => ({ kind: "standard", mode: "required", ...(retryConfig ? { retry: retryConfig } : {}) })
const mutation = <I, R>(definition: StandardMutationOperationDefinition<I, R>) => definition

/** Records transactions; staged outbox rows are durable only when the transaction commits. */
function fakeProvider(options: { commitFailures?: Array<Error | undefined> } = {}) {
  const committedOutbox: string[] = []
  const log: string[] = []
  let transactions = 0
  const root: InteractiveTransactionProvider = {
    dialect: "test",
    capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
    runInTransaction: async (work) => {
      const id = ++transactions
      const staged: string[] = []
      log.push(`begin ${id}`)
      const scoped = { ...root, stage: (value: string) => staged.push(value) }
      let result: Awaited<ReturnType<typeof work>>
      try {
        result = await work(scoped as never)
      } catch (error) {
        log.push(`rollback ${id}`)
        throw error
      }
      const failure = options.commitFailures?.[id - 1]
      if (failure) { log.push(`commit-failed ${id}`); throw failure }
      committedOutbox.push(...staged)
      log.push(`commit ${id}`)
      return result
    },
  }
  return { root, committedOutbox, log, transactions: () => transactions }
}

function environment(root: InteractiveTransactionProvider, extra: Partial<Parameters<typeof createOperationContext>[0]> = {}) {
  return createOperationContext({
    persistence: root,
    runtimeCapabilities,
    outboxSinkFactory: { create: (persistence) => ({ append: async (record) => { (persistence as unknown as { stage(value: string): void }).stage(record.idempotencyKey) } }) },
    ...extra,
  })
}

const outboxEffect = (key: string) => ({ name: key, outbox: { kind: "internal" as const, type: "retry.test", version: 1, tenantId: null, scope, scopeId, aggregateType: "row", aggregateId: "r1", payload: {}, idempotencyKey: key } })

function timerClock() {
  const delays: number[] = []
  const clock: TimerClock = {
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    setTimeout: (callback, ms) => { delays.push(ms); queueMicrotask(callback); return delays.length },
    clearTimeout: () => undefined,
  }
  return { clock, delays }
}

describe("whole-operation retry", () => {
  it("replays the whole attempt, reads included, until it succeeds and commits once", async () => {
    const { root, committedOutbox, log } = fakeProvider()
    let handlerCalls = 0
    let hookCalls = 0
    const definition = mutation({
      key: "retry-ok", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(),
      before: async ({ input }) => { hookCalls++; return input },
      execute: async ({ operation }) => {
        handlerCalls++
        operation.addDurableEffect(outboxEffect(`k-${handlerCalls}`))
        if (handlerCalls < 3) throw deadlock(`attempt ${handlerCalls}`)
        return { calls: handlerCalls }
      },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).resolves.toEqual({ calls: 3 })
    expect(handlerCalls).toBe(3)
    expect(hookCalls).toBe(3)
    // Only the successful attempt's outbox record is durable, exactly once.
    expect(committedOutbox).toEqual(["k-3"])
    expect(log).toEqual(["begin 1", "rollback 1", "begin 2", "rollback 2", "begin 3", "commit 3"])
  })

  it("surfaces the last error after maxAttempts", async () => {
    const { root, transactions } = fakeProvider()
    let calls = 0
    const definition = mutation({
      key: "retry-exhausted", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(retry({ maxAttempts: 3 })),
      execute: async () => { calls++; throw deadlock(`attempt ${calls}`) },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).rejects.toMatchObject({ message: "attempt 3" })
    expect(calls).toBe(3)
    expect(transactions()).toBe(3)
  })

  it("maxAttempts 1 never retries", async () => {
    const { root } = fakeProvider()
    let calls = 0
    const definition = mutation({ key: "one", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(retry({ maxAttempts: 1 })), execute: async () => { calls++; throw deadlock() } })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).rejects.toBeInstanceOf(RetryablePersistenceError)
    expect(calls).toBe(1)
  })

  it("retries a read operation as a whole", async () => {
    const { root } = fakeProvider()
    let calls = 0
    const definition: StandardReadOperationDefinition<unknown, number> = {
      key: "retry-read", kind: "read", exposure: "public", atomicity: atomicity(),
      execute: async () => { calls++; if (calls < 2) throw new RetryablePersistenceError("ser", undefined, "serialization_failure"); return calls },
    }
    await expect(runOperation({ operation: environment(root), definition, input: {} })).resolves.toBe(2)
  })

  it("retries a lock_timeout TimeoutError only when it is listed", async () => {
    const lockTimeout = () => new TimeoutError("lock", undefined, "lock_timeout")
    for (const [on, expected] of [[["deadlock"], 1], [["deadlock", "lock_timeout"], 2]] as const) {
      const { root } = fakeProvider()
      let calls = 0
      const definition = mutation({ key: `lt-${expected}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(retry({ on: [...on] })), execute: async () => { calls++; if (calls < 2) throw lockTimeout(); return "ok" } })
      const outcome = runOperation({ operation: environment(root), definition, input: {} })
      if (expected === 1) await expect(outcome).rejects.toBeInstanceOf(TimeoutError)
      else await expect(outcome).resolves.toBe("ok")
      expect(calls).toBe(expected)
    }
  })

  it.each<[string, () => Error]>([
    ["unique_violation", () => new ConflictError("dup", undefined, "unique_violation")],
    ["unknown persistence", () => new PersistenceError("boom")],
    ["unknown retryable", () => new RetryablePersistenceError("busy")],
    ["non-persistence framework error", () => new FrameworkCoreError("plain", "VALIDATION_ERROR" as never)],
    ["plain Error", () => new Error("deadlock")],
    ["plain Error carrying a deadlock classification", () => Object.assign(new Error("driver"), { classification: "deadlock" })],
    ["unlisted classification", () => new RetryablePersistenceError("lock", undefined, "lock_timeout" satisfies PersistenceFailureClassification)],
  ])("does not retry %s", async (_name, make) => {
    const { root } = fakeProvider()
    let calls = 0
    const definition = mutation({ key: "no-retry", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(), execute: async () => { calls++; throw make() } })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).rejects.toBeInstanceOf(Error)
    expect(calls).toBe(1)
  })

  it("retries a definite rollback reported at commit but never an unknown commit outcome", async () => {
    const rolledBack = fakeProvider({ commitFailures: [new TransactionRolledBackError("rolled back at commit", undefined, "serialization_failure")] })
    let calls = 0
    const definition = mutation({ key: "commit-rollback", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(), execute: async ({ operation }) => { calls++; operation.addDurableEffect(outboxEffect(`c-${calls}`)); return calls } })
    await expect(runOperation({ operation: environment(rolledBack.root), definition, input: {} })).resolves.toBe(2)
    expect(rolledBack.committedOutbox).toEqual(["c-2"])

    // A classified deadlock at commit that is NOT a TransactionRolledBackError: outcome unknown.
    const unknown = fakeProvider({ commitFailures: [deadlock("connection lost during commit")] })
    calls = 0
    await expect(runOperation({ operation: environment(unknown.root), definition, input: {} })).rejects.toMatchObject({ message: "connection lost during commit" })
    expect(calls).toBe(1)
    expect(unknown.transactions()).toBe(1)

    // A TransactionRolledBackError whose class is not listed is not retried either.
    const unlisted = fakeProvider({ commitFailures: [new TransactionRolledBackError("rolled back", undefined, "unknown")] })
    calls = 0
    await expect(runOperation({ operation: environment(unlisted.root), definition, input: {} })).rejects.toBeInstanceOf(TransactionRolledBackError)
    expect(calls).toBe(1)
  })

  it("resets effects, commit markers, audit and best-effort work between attempts and runs post-commit work once", async () => {
    const { root, committedOutbox } = fakeProvider({ commitFailures: [new TransactionRolledBackError("rolled back", undefined, "deadlock")] })
    const markerCommits: string[] = []
    const marker: CommitMarkerEntry = { name: "receipt", commit: async () => { markerCommits.push("commit") } }
    const audited: string[] = []
    let calls = 0
    let bestEffortRuns = 0
    let afterCommitRuns = 0
    let businessResultRuns = 0
    const human = { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
    const request = { requestId: "r1", correlationId: "c1", identity: { actor: human, subject: human }, scope, scopeId } as never
    const definition = mutation({
      key: "reset", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(),
      audit: { action: "reset.write", resourceType: "row", auditGuarantee: "durable", resolveResourceId: () => "r1" },
      execute: async ({ operation }) => {
        calls++
        operation.addDurableEffect(outboxEffect("business"))
        operation.addBestEffortEffect("notify", async () => { bestEffortRuns++ })
        return calls
      },
      afterCommit: async () => { afterCommitRuns++ },
    })
    const result = await runOperation({
      operation: { ...environment(root, { commitMarkers: [marker], auditSinkFactory: { create: () => ({ write: async (record) => { audited.push(record.action) } }) } }), request },
      definition, input: {},
      onBusinessResult: async () => { businessResultRuns++ },
    })
    expect(result).toBe(2)
    expect(calls).toBe(2)
    // One durable business record and one audit outbox record, from the successful attempt only.
    expect(committedOutbox.filter(key => key === "business")).toHaveLength(1)
    expect(committedOutbox.filter(key => key.startsWith("audit:"))).toHaveLength(1)
    expect(committedOutbox).toHaveLength(2)
    // Marker runs once per attempt that reached commit (2), never duplicated into attempt 2.
    expect(markerCommits).toEqual(["commit", "commit"])
    expect(bestEffortRuns).toBe(1)
    expect(afterCommitRuns).toBe(1)
    expect(businessResultRuns).toBe(1)
    expect(audited).toEqual([])
  })

  it("never runs best-effort effects registered by a failed attempt", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    let calls = 0
    const definition = mutation({
      key: "effects-discarded", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(),
      execute: async ({ operation }) => {
        calls++
        operation.addBestEffortEffect(`effect-${calls}`, async () => { ran.push(`effect-${calls}`) })
        if (calls === 1) throw deadlock()
        return "ok"
      },
    })
    await runOperation({ operation: environment(root), definition, input: {} })
    expect(ran).toEqual(["effect-2"])
  })

  it("waits with the declared backoff on the injected clock", async () => {
    const { root } = fakeProvider()
    const { clock, delays } = timerClock()
    let calls = 0
    const definition = mutation({
      key: "backoff", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
      atomicity: atomicity({ maxAttempts: 4, on: ["deadlock"], backoff: { initialMs: 100, maxMs: 250, multiplier: 2, jitter: "none" } }),
      execute: async () => { calls++; if (calls < 4) throw deadlock(); return calls },
    })
    await expect(runOperation({ operation: environment(root, { clock }), definition, input: {} })).resolves.toBe(4)
    expect(delays).toEqual([100, 200, 250])
  })

  it("applies equal jitter by default (between half and the full delay)", async () => {
    const { root } = fakeProvider()
    const { clock, delays } = timerClock()
    let calls = 0
    const definition = mutation({ key: "jitter", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 100, maxMs: 100 } }), execute: async () => { calls++; if (calls < 2) throw deadlock(); return calls } })
    await runOperation({ operation: environment(root, { clock }), definition, input: {} })
    expect(delays).toHaveLength(1)
    expect(delays[0]).toBeGreaterThanOrEqual(50)
    expect(delays[0]).toBeLessThanOrEqual(100)
  })

  it("stops retrying when the next wait would cross the deadline", async () => {
    const { root, transactions } = fakeProvider()
    const now = new Date("2026-01-01T00:00:00.000Z")
    let calls = 0
    const definition = mutation({
      key: "deadline", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
      atomicity: atomicity({ maxAttempts: 5, on: ["deadlock"], backoff: { initialMs: 5_000, maxMs: 5_000, jitter: "none" } }),
      execute: async () => { calls++; throw deadlock(`attempt ${calls}`) },
    })
    await expect(runOperation({
      operation: environment(root, { clock: { now: () => now }, deadline: createExecutionDeadline(new Date(now.getTime() + 1_000)) }),
      definition, input: {},
    })).rejects.toMatchObject({ message: "attempt 1" })
    expect(transactions()).toBe(1)
  })

  it("stops waiting when the operation is cancelled", async () => {
    const { root } = fakeProvider()
    const controller = new AbortController()
    let calls = 0
    const timers: { cleared: number } = { cleared: 0 }
    const clock: TimerClock = { now: () => new Date("2026-01-01T00:00:00.000Z"), setTimeout: () => { queueMicrotask(() => controller.abort(new Error("shutdown"))); return 1 }, clearTimeout: () => { timers.cleared++ } }
    const definition = mutation({ key: "cancel", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 5, on: ["deadlock"], backoff: { initialMs: 10, maxMs: 10, jitter: "none" } }), execute: async () => { calls++; throw deadlock() } })
    await expect(runOperation({ operation: environment(root, { clock, signal: controller.signal }), definition, input: {} })).rejects.toMatchObject({ code: "CANCELLED" })
    expect(calls).toBe(1)
    expect(timers.cleared).toBe(1)
  })

  it("applies the documented backoff defaults (25 ms doubling, capped at 500 ms) when none is declared", async () => {
    const { root } = fakeProvider()
    const { clock, delays } = timerClock()
    let calls = 0
    const definition = mutation({ key: "defaults", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 10, on: ["deadlock"] }), execute: async () => { calls++; if (calls < 10) throw deadlock(); return calls } })
    await runOperation({ operation: environment(root, { clock }), definition, input: {} })
    expect(delays).toHaveLength(9)
    // Equal jitter keeps each delay within [base / 2, base].
    const bases = [25, 50, 100, 200, 400, 500, 500, 500, 500]
    bases.forEach((base, index) => {
      expect(delays[index]).toBeGreaterThanOrEqual(Math.floor(base / 2))
      expect(delays[index]).toBeLessThanOrEqual(base)
    })
  })

  it("accepts an initial delay above the default cap and uses it as the cap", async () => {
    const { root } = fakeProvider()
    const { clock, delays } = timerClock()
    let calls = 0
    const definition = mutation({ key: "big-initial", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 3, on: ["deadlock"], backoff: { initialMs: 2_000, jitter: "none" } }), execute: async () => { calls++; if (calls < 3) throw deadlock(); return calls } })
    await runOperation({ operation: environment(root, { clock, deadline: createExecutionDeadline(new Date("2026-01-01T01:00:00.000Z")) }), definition, input: {} })
    expect(delays).toEqual([2_000, 2_000])
  })

  it("does not schedule a timer for a zero delay", async () => {
    const { root } = fakeProvider()
    const { clock, delays } = timerClock()
    let calls = 0
    const definition = mutation({ key: "zero", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(), execute: async () => { calls++; if (calls < 3) throw deadlock(); return calls } })
    await runOperation({ operation: environment(root, { clock }), definition, input: {} })
    expect(delays).toEqual([])
  })

  it("retries while the delay is shorter than the time left and gives up when it would reach the deadline exactly", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z")
    for (const [remainingMs, expectedCalls] of [[101, 2], [100, 1]] as const) {
      const { root } = fakeProvider()
      const { clock } = timerClock()
      let calls = 0
      const definition = mutation({ key: `boundary-${remainingMs}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 100, maxMs: 100, jitter: "none" } }), execute: async () => { calls++; if (calls < 2) throw deadlock(); return calls } })
      const outcome = runOperation({ operation: environment(root, { clock, deadline: createExecutionDeadline(new Date(now.getTime() + remainingMs)) }), definition, input: {} })
      if (expectedCalls === 1) await expect(outcome).rejects.toBeInstanceOf(RetryablePersistenceError)
      else await expect(outcome).resolves.toBe(2)
      expect(calls).toBe(expectedCalls)
    }
  })

  it("does not wait at all once the operation is already cancelled", async () => {
    const { root } = fakeProvider()
    const controller = new AbortController()
    const scheduled: number[] = []
    const clock: TimerClock = { now: () => new Date("2026-01-01T00:00:00.000Z"), setTimeout: (_cb, ms) => { scheduled.push(ms); return 1 }, clearTimeout: () => undefined }
    const definition = mutation({ key: "pre-aborted", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 3, on: ["deadlock"], backoff: { initialMs: 10, maxMs: 10, jitter: "none" } }), execute: async () => { controller.abort(new Error("stop")); throw deadlock() } })
    await expect(runOperation({ operation: environment(root, { clock, signal: controller.signal }), definition, input: {} })).rejects.toMatchObject({ code: "CANCELLED" })
    expect(scheduled).toEqual([])
  })

  it("uses the global timers when the clock cannot schedule, or can only half do so", async () => {
    const now = () => new Date("2026-01-01T00:00:00.000Z")
    const used: string[] = []
    const clocks = [
      { now },
      { now, setTimeout: () => { used.push("setTimeout"); return 1 } },
      { now, clearTimeout: () => { used.push("clearTimeout") } },
    ]
    for (const clock of clocks) {
      const { root } = fakeProvider()
      let calls = 0
      const definition = mutation({ key: "global-timers", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 1, maxMs: 1, jitter: "none" } }), execute: async () => { calls++; if (calls < 2) throw deadlock(); return calls } })
      await expect(runOperation({ operation: environment(root, { clock: clock as never }), definition, input: {} })).resolves.toBe(2)
    }
    expect(used).toEqual([])
  })

  it("cancelling during a wait on the global timers rejects with CANCELLED and clears the timer", async () => {
    const { root } = fakeProvider()
    const controller = new AbortController()
    let calls = 0
    const definition = mutation({ key: "global-cancel", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity({ maxAttempts: 3, on: ["deadlock"], backoff: { initialMs: 5_000, maxMs: 5_000, jitter: "none" } }), execute: async () => { calls++; setTimeout(() => controller.abort(new Error("stop")), 10); throw deadlock() } })
    const started = Date.now()
    await expect(runOperation({ operation: environment(root, { signal: controller.signal }), definition, input: {} })).rejects.toMatchObject({ code: "CANCELLED" })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(calls).toBe(1)
  })

  it("emits a telemetry event with the attempt number for each retry", async () => {
    const { root } = fakeProvider()
    const events: Array<{ name: string; attributes: Record<string, unknown> }> = []
    let calls = 0
    const definition = mutation({ key: "telemetry", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(), execute: async () => { calls++; if (calls < 3) throw deadlock(); return calls } })
    await runOperation({ operation: environment(root, { telemetry: { emit: (event: never) => { events.push(event) } } as never }), definition, input: {} })
    const retries = events.filter(event => event.name === "operation.transaction.retry")
    expect(retries.map(event => [event.attributes.attempt, event.attributes.nextAttempt, event.attributes.maxAttempts, event.attributes.classification, event.attributes.operationKey])).toEqual([[1, 2, 3, "deadlock", "telemetry"], [2, 3, 3, "deadlock", "telemetry"]])
  })
})

describe("nested operations under whole-operation retry", () => {
  it("replays the root, and with it the joined child, once per attempt; the child never retries on its own", async () => {
    const { root, committedOutbox } = fakeProvider()
    let childCalls = 0
    let rootCalls = 0
    const child = mutation<string, string>({
      key: "child", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
      // A child's own retry declaration is ignored: it never retries when joined.
      atomicity: atomicity(retry({ maxAttempts: 5 })),
      execute: async ({ operation, input }) => {
        childCalls++
        operation.addDurableEffect(outboxEffect(`child-${childCalls}`))
        if (childCalls === 1) throw deadlock("child deadlock")
        return `child-${input}`
      },
    })
    const parent = mutation({
      key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(retry({ maxAttempts: 3 })),
      execute: async ({ operation }) => {
        rootCalls++
        operation.addDurableEffect(outboxEffect(`root-${rootCalls}`))
        return operation.invoke(child, "x")
      },
    })
    await expect(runOperation({ operation: environment(root), definition: parent, input: {} })).resolves.toBe("child-x")
    expect(rootCalls).toBe(2)
    expect(childCalls).toBe(2)
    expect([...committedOutbox].sort()).toEqual(["child-2", "root-2"])
  })

  it("an invoker-composed top-level operation retries on its own", async () => {
    const { root } = fakeProvider()
    let calls = 0
    const definition = mutation({ key: "composed", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: atomicity(), execute: async () => { calls++; if (calls < 2) throw deadlock(); return "ok" } })
    const invoker = createOperationInvoker(environment(root))
    await expect(invoker.invoke(definition, {})).resolves.toBe("ok")
    expect(calls).toBe(2)
  })
})

describe("transaction retry configuration", () => {
  const define = (retryConfig: unknown, extra: Record<string, unknown> = {}, atomicityOverride: Record<string, unknown> = {}) => mutation({
    key: "config", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
    atomicity: { kind: "standard", mode: "required", retry: retryConfig as TransactionRetryConfig, ...atomicityOverride } as never,
    execute: async () => "ok", ...extra,
  } as never)
  const run = (definition: OperationDefinition<unknown, unknown>) => runOperation({ operation: environment(fakeProvider().root), definition, input: {} })

  it.each<[string, unknown, RegExp]>([
    ["not an object", "deadlock", /Transaction retry for operation config must be an object\./],
    ["null", null, /must be an object/],
    ["array", [], /must be an object/],
    ["maxAttempts 0", { maxAttempts: 0, on: ["deadlock"] }, /maxAttempts must be an integer from 1 to 10\./],
    ["maxAttempts 11", { maxAttempts: 11, on: ["deadlock"] }, /maxAttempts must be an integer from 1 to 10\./],
    ["maxAttempts fractional", { maxAttempts: 2.5, on: ["deadlock"] }, /maxAttempts must be an integer/],
    ["maxAttempts missing", { on: ["deadlock"] }, /maxAttempts must be an integer/],
    ["on missing", { maxAttempts: 2 }, /at least one failure classification in "on"\./],
    ["on empty", { maxAttempts: 2, on: [] }, /at least one failure classification/],
    ["on not an array", { maxAttempts: 2, on: "deadlock" }, /at least one failure classification/],
    ["unique_violation trigger", { maxAttempts: 2, on: ["unique_violation"] }, /cannot retry on "unique_violation"\. Fix: use only deadlock, serialization_failure, lock_timeout\./],
    ["unknown trigger", { maxAttempts: 2, on: ["unknown"] }, /cannot retry on "unknown"/],
    ["non-string trigger", { maxAttempts: 2, on: [1] }, /cannot retry on a non-string classification\. Fix: use only/],
    ["unrecognised trigger", { maxAttempts: 2, on: ["deadlock", "timeout"] }, /cannot retry on "timeout"/],
    ["unknown property", { maxAttempts: 2, on: ["deadlock"], extra: true }, /has unknown property "extra"\./],
    ["backoff not an object", { maxAttempts: 2, on: ["deadlock"], backoff: 5 }, /backoff must be an object\./],
    ["backoff null", { maxAttempts: 2, on: ["deadlock"], backoff: null }, /backoff must be an object\./],
    ["backoff array", { maxAttempts: 2, on: ["deadlock"], backoff: [] }, /backoff must be an object\./],
    ["backoff unknown property", { maxAttempts: 2, on: ["deadlock"], backoff: { foo: 1 } }, /backoff has unknown property "foo"\./],
    ["backoff negative initial", { maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: -1 } }, /Transaction retry for operation config backoff initialDelayMs/],
    ["backoff max below initial", { maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 100, maxMs: 50 } }, /backoff maxDelayMs/],
    ["backoff multiplier below 1", { maxAttempts: 2, on: ["deadlock"], backoff: { multiplier: 0.5 } }, /backoff backoffMultiplier/],
    ["backoff bad jitter", { maxAttempts: 2, on: ["deadlock"], backoff: { jitter: "full" } }, /backoff jitter/],
  ])("rejects %s with ConfigurationError", async (_name, config, message) => {
    const failure = await run(define(config)).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(ConfigurationError)
    expect((failure as Error).message).toMatch(message)
  })

  it("accepts the documented bounds and applies defaults", async () => {
    await expect(run(define({ maxAttempts: 10, on: ["deadlock", "serialization_failure", "lock_timeout"] }))).resolves.toBe("ok")
    await expect(run(define({ maxAttempts: 1, on: ["deadlock"], backoff: { initialMs: 1_000, jitter: "none" } }))).resolves.toBe("ok")
  })

  it("requires required atomicity on a read, and rejects the removed execution mode, atomic batches and atomic-batch atomicity", async () => {
    const readDefinition = { key: "read-preferred", kind: "read", exposure: "public", atomicity: { kind: "standard", mode: "preferred", retry: retry() }, execute: async () => 1 } as never
    await expect(run(readDefinition)).rejects.toThrow(/requires required atomicity/)
    await expect(run(define(retry(), { execution: { kind: "retryable-transaction", maxAttempts: 2, delay: 0, backoff: 1, maxDelay: 0 } }))).rejects.toThrow(/retryable-transaction.*removed in 0\.5\.0.*atomicity: \{ kind: "standard", mode: "required", retry/)
    await expect(run(define(retry(), { atomicBatch: { prepare: async () => ({ commands: [], result: "ok" }) } }))).rejects.toThrow(/atomic-batch fallback/)
    const batch = { key: "batch", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "atomic-batch", retry: retry() }, prepare: async () => ({ commands: [], result: 1 }) } as never
    await expect(run(batch)).rejects.toThrow('Operation batch refused: transaction retry needs an interactive transaction, which an atomic batch lacks. Fix: remove the retry setting, or use standard atomicity.')
  })

  it("refuses retry on a provider without interactive transactions instead of silently ignoring it", async () => {
    const noTransactions: PersistenceProvider = { dialect: "test", capabilities: { ...capabilities, interactiveTransactions: false } as never, repository: (() => { throw new Error("unused") }) as never }
    const definition = define(retry())
    await expect(runOperation({ operation: createOperationContext({ persistence: noTransactions, runtimeCapabilities }), definition, input: {} })).rejects.toThrow(/requires interactive transactions/)
  })
})
