import { describe, expect, it, vi } from "vitest"
import { runOperation, runOperationDetailed } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import { createExecutionDeadline } from "../deadline"
import { ValidationError } from "../../domain/errors"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import type { CommittedEffectFailure } from "../committedEffectFailure"
import { MAX_RECORDED_EFFECT_FAILURES } from "../committedEffectFailure"

// These tests exercise pipeline mechanics, not mutation authority: their authorizers allow without a plan, so
// they opt out of the strict default (strict authority is covered by mutationAuthorityPlan.test.ts).
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })

const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true }
const runtimeCapabilities = { deferredExecution: true } as never

function provider(runInTransaction?: InteractiveTransactionProvider["runInTransaction"]): InteractiveTransactionProvider {
  const self: InteractiveTransactionProvider = {
    dialect: "test",
    capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
    runInTransaction: runInTransaction ?? (async (work) => work(self)),
  }
  return self
}

const allow = { authorize: async () => ({ allowed: true }) }

describe("post-commit failure contract", () => {
  it("returns the committed result, reports every failure, and isolates a failing handler", async () => {
    const seen: CommittedEffectFailure[] = []
    const handler = vi.fn((failure: CommittedEffectFailure) => { seen.push(failure); throw new Error("pager down") })
    const outcome = await runOperationDetailed({
      operation: createOperationContext({ persistence: provider(), runtimeCapabilities, idGenerator: () => "op-1", onCommittedEffectFailure: handler }),
      definition: { key: "post-commit", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => ({ id: "r1" }), afterCommit: async () => { throw new Error("email failed") } },
      input: {},
      onBusinessResult: async () => { throw new Error("projection failed") },
    })
    expect(outcome).toMatchObject({ result: { id: "r1" }, committed: true })
    expect(outcome.postCommitEffectFailures?.map((failure) => failure.phase)).toEqual(["onBusinessResult", "afterCommit"])
    expect(seen.map((failure) => [failure.phase, failure.operationId, failure.errorType])).toEqual([["onBusinessResult", "op-1", "Error"], ["afterCommit", "op-1", "Error"]])
    expect(Object.isFrozen(seen[0])).toBe(true)
  })

  it("plain runOperation also resolves; an async handler rejection is contained", async () => {
    const handler = vi.fn(async () => { throw new Error("async pager down") })
    await expect(runOperation({
      operation: createOperationContext({ persistence: provider(), runtimeCapabilities, onCommittedEffectFailure: handler }),
      definition: { key: "post-commit-plain", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => "done", afterCommit: async () => { throw new Error("webhook failed") } },
      input: {},
    })).resolves.toBe("done")
    expect(handler).toHaveBeenCalledOnce()
  })

  it("bounds retained failure records while still notifying for each one", async () => {
    const handler = vi.fn()
    const outcome = await runOperationDetailed({
      operation: createOperationContext({ persistence: provider(), runtimeCapabilities, onCommittedEffectFailure: handler }),
      definition: { key: "many-failures", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => 1, afterCommit: Array.from({ length: MAX_RECORDED_EFFECT_FAILURES + 20 }, () => async () => { throw new Error("x") }) },
      input: {},
    })
    expect(outcome.postCommitEffectFailures).toHaveLength(MAX_RECORDED_EFFECT_FAILURES)
    expect(handler).toHaveBeenCalledTimes(MAX_RECORDED_EFFECT_FAILURES + 20)
  })
})

describe("transaction deadline propagation", () => {
  it("passes the remaining deadline to providers that enforce transaction timeouts", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z")
    const seen: unknown[] = []
    const tx = provider()
    ;(tx as { capabilities: object }).capabilities = { ...capabilities, transactionTimeouts: true }
    tx.runInTransaction = async (work, options) => { seen.push(options); return work(tx) }
    const environment = createOperationContext({ persistence: tx, runtimeCapabilities, clock: { now: () => now }, deadline: createExecutionDeadline(new Date(now.getTime() + 5_000)) })
    await runOperation({ operation: environment, definition: { key: "deadline-a", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required", transactionOptions: { isolationLevel: "serializable" } }, execute: async () => 1 }, input: {} })
    await runOperation({ operation: environment, definition: { key: "deadline-b", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required", transactionOptions: { timeoutMs: 250 } }, execute: async () => 1 }, input: {} })
    expect(seen).toEqual([{ isolationLevel: "serializable", timeoutMs: 5_000, io: expect.anything() }, { timeoutMs: 250, io: expect.anything() }])
  })

  it("leaves options untouched for providers without the capability and validates timeoutMs", async () => {
    const seen: unknown[] = []
    const tx = provider()
    tx.runInTransaction = async (work, options) => { seen.push(options); return work(tx) }
    await runOperation({ operation: createOperationContext({ persistence: tx, runtimeCapabilities }), definition: { key: "plain", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => 1 }, input: {} })
    // Without the timeout capability only the run's `io` is added; nothing else is touched.
    expect(seen).toEqual([{ io: expect.objectContaining({ signal: expect.any(AbortSignal), deadline: expect.anything() }) }])
    await expect(runOperation({ operation: createOperationContext({ persistence: tx, runtimeCapabilities }), definition: { key: "bad", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required", transactionOptions: { timeoutMs: 0 } }, execute: async () => 1 }, input: {} })).rejects.toThrow("timeoutMs")
  })
})

describe("operation.completed telemetry", () => {
  it("emits one event per run with outcome, duration, and error code", async () => {
    let now = 1_000
    const events: { name: string; attributes: Record<string, unknown> }[] = []
    const environment = createOperationContext({ persistence: provider(), runtimeCapabilities, clock: { now: () => new Date(now) }, idGenerator: () => "op", telemetry: { emit: (event) => { events.push(event as never) } } })
    await runOperation({ operation: environment, definition: { key: "ok", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => { now += 42; return 1 } }, input: {} })
    await expect(runOperation({ operation: environment, definition: { key: "bad", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => { throw new ValidationError("nope") } }, input: {} })).rejects.toThrow("nope")
    await runOperation({ operation: environment, definition: { key: "warn", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => 1, afterCommit: async () => { throw new Error("x") } }, input: {} })
    const completed = events.filter((event) => event.name === "operation.completed").map((event) => event.attributes)
    expect(completed).toEqual([
      expect.objectContaining({ operationKey: "ok", outcome: "success", durationMs: 42, operationKind: "mutation" }),
      expect.objectContaining({ operationKey: "bad", outcome: "error", errorCode: "VALIDATION_ERROR" }),
      expect.objectContaining({ operationKey: "warn", outcome: "committed_with_effect_failures" }),
    ])
  })

  it("never lets a failing telemetry sink or clock change the result", async () => {
    const environment = createOperationContext({ persistence: provider(), runtimeCapabilities, telemetry: { emit: () => { throw new Error("sink down") } } })
    await expect(runOperation({ operation: environment, definition: { key: "ok", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute: async () => "fine" }, input: {} })).resolves.toBe("fine")
  })
})
