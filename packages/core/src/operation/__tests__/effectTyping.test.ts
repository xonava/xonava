import { describe, expect, it, vi } from "vitest"
import { runOperation, runOperationDetailed } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext, createPostCommitOperationContext } from "../operationContext"
import { createOperationRunContext } from "../operationContext"
import { commitOnlyEffect, retrySafeEffect, type OperationEffect } from "../operationEffect"
import { OperationEffectCollector } from "../operationEffectCollector"
import {
  ConfigurationError, EffectCollectorDisposedError, EffectNotDeferrableError, EffectRegistrationClosedError, RetryablePersistenceError, RuntimeCapabilityError,
  TransactionRolledBackError, UntypedEffectError,
} from "../../domain"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import type { MutationOperationContext } from "../operationContext"
import type { StandardMutationOperationDefinition } from "../operationDefinition"
import type { TransactionRetryConfig } from "../transactionRetry"

// Pipeline mechanics only: authorizers allow without a plan, so these tests opt out of strict mutation authority.
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, strictEffectTyping: false, ...args })

const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true }
const runtimeCapabilities = { deferredExecution: true } as never
const allow = { authorize: async () => ({ allowed: true }) }
const deadlock = () => new RetryablePersistenceError("deadlock", undefined, "deadlock")
const retry = (maxAttempts: number): TransactionRetryConfig => ({ maxAttempts, on: ["deadlock", "serialization_failure"], backoff: { initialMs: 0, maxMs: 0, jitter: "none" } })
const retrying = (maxAttempts = 5) => ({ kind: "standard", mode: "required", retry: retry(maxAttempts) }) as const
const plain = { kind: "standard", mode: "required" } as const
const mutation = <I, R>(definition: StandardMutationOperationDefinition<I, R>) => definition

/** Records transactions. `commitFailures[i]` makes transaction i+1 fail at COMMIT after its callback returned. */
function fakeProvider(options: { commitFailures?: Array<Error | undefined> } = {}) {
  const log: string[] = []
  let transactions = 0
  const root: InteractiveTransactionProvider = {
    dialect: "test",
    capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
    runInTransaction: async (work) => {
      const id = ++transactions
      log.push(`begin ${id}`)
      let result: Awaited<ReturnType<typeof work>>
      try { result = await work(root) } catch (error) { log.push(`rollback ${id}`); throw error }
      const failure = options.commitFailures?.[id - 1]
      if (failure) { log.push(`commit-failed ${id}`); throw failure }
      log.push(`commit ${id}`)
      return result
    },
  }
  return { root, log, transactions: () => transactions }
}

type Extra = Partial<Parameters<typeof createOperationContext>[0]>
const environment = (root: InteractiveTransactionProvider, extra: Extra = {}) => createOperationContext({ persistence: root, runtimeCapabilities, ...extra })

describe("retry-count: commit-only runs exactly once, retry-safe once per attempt", () => {
  it.each([1, 2, 3, 5])("a failing attempt count of %i: retry-safe runs per attempt, commit-only once after the committed attempt", async (failures) => {
    const { root, log } = fakeProvider()
    const runs = { retrySafe: 0, commitOnly: 0, attempts: 0 }
    const definition = mutation({
      key: `counts-${failures}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(failures + 1),
      execute: async ({ operation }) => {
        runs.attempts++
        await operation.addEffect(retrySafeEffect({ name: "invalidate", run: async () => { runs.retrySafe++ } }))
        await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { runs.commitOnly++ } }))
        if (runs.attempts <= failures) throw deadlock()
        return runs.attempts
      },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).resolves.toBe(failures + 1)
    expect(runs).toEqual({ retrySafe: failures + 1, commitOnly: 1, attempts: failures + 1 })
    expect(log.filter((line) => line.startsWith("commit "))).toHaveLength(1)
  })

  it("a definite rollback at COMMIT discards the commit-only effect of that attempt and keeps the committed attempt's", async () => {
    const { root } = fakeProvider({ commitFailures: [new TransactionRolledBackError("rolled back", undefined, "serialization_failure"), new TransactionRolledBackError("rolled back", undefined, "serialization_failure")] })
    const ran: string[] = []
    let attempt = 0
    const definition = mutation({
      key: "commit-rollback", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(5),
      execute: async ({ operation }) => {
        const mine = ++attempt
        await operation.addEffect(commitOnlyEffect({ name: `notify-${mine}`, run: async () => { ran.push(`notify-${mine}`) } }))
        await operation.addEffect(retrySafeEffect({ name: `warm-${mine}`, run: async () => { ran.push(`warm-${mine}`) } }))
        return mine
      },
    })
    await runOperation({ operation: environment(root), definition, input: {} })
    expect(ran).toEqual(["warm-1", "warm-2", "warm-3", "notify-3"])
  })

  it("an exhausted retry budget never runs a commit-only effect, while retry-safe effects ran in every attempt", async () => {
    const { root } = fakeProvider()
    const runs = { retrySafe: 0, commitOnly: 0 }
    const definition = mutation({
      key: "exhausted", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        await operation.addEffect(retrySafeEffect({ name: "warm", run: async () => { runs.retrySafe++ } }))
        await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { runs.commitOnly++ } }))
        throw deadlock()
      },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).rejects.toBeInstanceOf(RetryablePersistenceError)
    expect(runs).toEqual({ retrySafe: 3, commitOnly: 0 })
  })

  it("without retry configured a commit-only effect runs once and a failed run never runs it", async () => {
    const { root } = fakeProvider()
    const runs: string[] = []
    const ok = mutation({
      key: "no-retry-ok", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { runs.push("ok") } })); return 1 },
    })
    const failing = mutation({
      key: "no-retry-fail", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { runs.push("fail") } })); throw new Error("boom") },
    })
    await runOperation({ operation: environment(root), definition: ok, input: {} })
    await expect(runOperation({ operation: environment(root), definition: failing, input: {} })).rejects.toThrow("boom")
    expect(runs).toEqual(["ok"])
  })

  it("runs commit-only effects after commit, in registration order, and retry-safe effects before it", async () => {
    const { root, log } = fakeProvider()
    const definition = mutation({
      key: "ordering", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => {
        await operation.addEffect(commitOnlyEffect({ name: "first", run: async () => { log.push("commit-only first") } }))
        await operation.addEffect(retrySafeEffect({ name: "warm", run: async () => { log.push("retry-safe warm") } }))
        await operation.addEffect(commitOnlyEffect({ name: "second", run: async () => { log.push("commit-only second") } }))
        return 1
      },
    })
    await runOperation({ operation: environment(root), definition, input: {} })
    expect(log).toEqual(["begin 1", "retry-safe warm", "commit 1", "commit-only first", "commit-only second"])
  })

  it("a failing retry-safe effect fails the attempt, so a classified failure is retried and nothing deferred survives", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    let attempt = 0
    const definition = mutation({
      key: "retry-safe-fails", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        const mine = ++attempt
        await operation.addEffect(commitOnlyEffect({ name: `notify-${mine}`, run: async () => { ran.push(`notify-${mine}`) } }))
        await operation.addEffect(retrySafeEffect({ name: "flaky", run: async () => { if (mine === 1) throw deadlock() } }))
        return mine
      },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).resolves.toBe(2)
    expect(ran).toEqual(["notify-2"])
  })

  it("an unclassified retry-safe failure surfaces without a retry and without running commit-only effects", async () => {
    const { root, transactions } = fakeProvider()
    const ran: string[] = []
    const definition = mutation({
      key: "retry-safe-unclassified", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { ran.push("notify") } }))
        await operation.addEffect(retrySafeEffect({ name: "bad", run: async () => { throw new Error("nope") } }))
        return 1
      },
    })
    await expect(runOperation({ operation: environment(root), definition, input: {} })).rejects.toThrow("nope")
    expect(transactions()).toBe(1)
    expect(ran).toEqual([])
  })

  it("hands a retry-safe effect the run's identity, signal and deadline but no persistence", async () => {
    const { root } = fakeProvider()
    const seen: Array<Record<string, unknown>> = []
    const definition = mutation({
      key: "retry-safe-context", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => {
        await operation.addEffect(retrySafeEffect({ name: "inspect", run: async (context) => { seen.push({ ...context }) } }))
        return operation.operationId
      },
    })
    const id = await runOperation({ operation: environment(root, { idGenerator: () => "op-1" }), definition, input: {} })
    expect(id).toBe("op-1")
    expect(seen).toHaveLength(1)
    expect(Object.keys(seen[0]!).sort()).toEqual(["deadline", "operationId", "services", "signal"])
    expect(seen[0]!.operationId).toBe("op-1")
  })

  it("refuses to run a retry-safe effect once the run is cancelled", async () => {
    const { root } = fakeProvider()
    const controller = new AbortController()
    const run = vi.fn(async () => undefined)
    const definition = mutation({
      key: "retry-safe-cancelled", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { controller.abort(new Error("stop")); await operation.addEffect(retrySafeEffect({ name: "late", run })); return 1 },
    })
    await expect(runOperation({ operation: environment(root, { signal: controller.signal }), definition, input: {} })).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
})

describe("a commit-only effect that cannot be deferred is refused with a typed error", () => {
  it("refuses it without the deferredExecution capability and never runs it", async () => {
    const { root } = fakeProvider()
    const run = vi.fn(async () => undefined)
    const definition = mutation({
      key: "no-capability", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { await operation.addEffect(commitOnlyEffect({ name: "notify", run })); return 1 },
    })
    const error = await runOperation({ operation: environment(root, { runtimeCapabilities: { deferredExecution: false, cache: false } as never }), definition, input: {} }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(EffectNotDeferrableError)
    expect(error).toMatchObject({ code: "EFFECT_NOT_DEFERRABLE", details: { reason: "deferred-execution-unavailable", effectName: "notify" } })
    expect(run).not.toHaveBeenCalled()
  })

  it("keeps a retry-safe effect available without the capability: it is never deferred", async () => {
    const { root } = fakeProvider()
    const run = vi.fn(async () => undefined)
    const definition = mutation({
      key: "retry-safe-no-capability", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { await operation.addEffect(retrySafeEffect({ name: "warm", run })); return 1 },
    })
    await runOperation({ operation: environment(root, { runtimeCapabilities: { deferredExecution: false, cache: false } as never }), definition, input: {} })
    expect(run).toHaveBeenCalledOnce()
  })

  it("refuses a commit-only effect past the deferred budget and keeps the legacy ConfigurationError for the untyped path", async () => {
    const run = createOperationRunContext(createOperationContext({ persistence: fakeProvider().root, runtimeCapabilities }))
    for (let i = 0; i < OperationEffectCollector.defaultMaxDeferredEffects; i++) await run.addEffect(commitOnlyEffect({ name: `e${i}`, run: async () => undefined }))
    await expect(run.addEffect(commitOnlyEffect({ name: "over", run: async () => undefined }))).rejects.toMatchObject({ code: "EFFECT_NOT_DEFERRABLE", details: { reason: "deferred-budget-exhausted", effectName: "over" } })
    expect(() => run.addBestEffortEffect("over", async () => undefined)).toThrow(ConfigurationError)
    expect(run.bestEffortEffects).toHaveLength(OperationEffectCollector.defaultMaxDeferredEffects)
  })

  it("keeps the legacy RuntimeCapabilityError for the untyped path", () => {
    const run = createOperationRunContext(createOperationContext({ persistence: fakeProvider().root, runtimeCapabilities: { deferredExecution: false, cache: false } as never }))
    expect(() => run.addBestEffortEffect("n", async () => undefined)).toThrow(RuntimeCapabilityError)
  })

  it("refuses an effect registered through a context leaked from a rolled-back attempt, whatever its kind", async () => {
    const { root } = fakeProvider()
    const leaked: MutationOperationContext[] = []
    const ran: string[] = []
    let attempt = 0
    const definition = mutation({
      key: "leaked", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        const mine = ++attempt
        leaked.push(operation)
        if (mine === 1) throw deadlock()
        // Attempt 2 tries to smuggle effects through attempt 1's context: its run was disposed with the rollback.
        const stale = leaked[0]!
        await expect(stale.addEffect(commitOnlyEffect({ name: "stale-commit", run: async () => { ran.push("stale-commit") } }))).rejects.toBeInstanceOf(EffectCollectorDisposedError)
        await expect(stale.addEffect(retrySafeEffect({ name: "stale-safe", run: async () => { ran.push("stale-safe") } }))).rejects.toBeInstanceOf(EffectCollectorDisposedError)
        expect(() => stale.addBestEffortEffect("stale-legacy", async () => { ran.push("stale-legacy") })).toThrow(EffectCollectorDisposedError)
        return mine
      },
    })
    await runOperation({ operation: environment(root), definition, input: {} })
    expect(ran).toEqual([])
  })

  it("refuses a retry-safe effect from a post-commit context and a commit-only one still defers", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const definition = mutation({
      key: "post-commit-kinds", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => {
        await operation.addEffect(commitOnlyEffect({
          name: "outer",
          run: async (post) => {
            await expect(post.addEffect(retrySafeEffect({ name: "warm", run: async () => { ran.push("warm") } }))).rejects.toBeInstanceOf(EffectRegistrationClosedError)
            await expect(post.addEffect({ ...retrySafeEffect({ name: "forged", run: async () => undefined }) } as unknown as OperationEffect)).rejects.toBeInstanceOf(UntypedEffectError)
            await post.addEffect(commitOnlyEffect({ name: "inner", run: async (inner) => { expect(inner).toBe(post); ran.push("inner") } }))
            ran.push("outer")
          },
        }))
        return 1
      },
    })
    const outcome = await runOperationDetailed({ operation: environment(root), definition, input: {} })
    expect(outcome.postCommitEffectFailures).toBeUndefined()
    expect(ran).toEqual(["outer", "inner"])
  })

  it("rejects a retry-safe effect registered after the transaction closed (collector no longer pre-commit)", async () => {
    const run = createOperationRunContext(createOperationContext({ persistence: fakeProvider().root, runtimeCapabilities }))
    run.takePreCommitEffects()
    await expect(run.addEffect(retrySafeEffect({ name: "late", run: async () => undefined }))).rejects.toBeInstanceOf(EffectRegistrationClosedError)
  })

  it("fails closed when a deferred commit-only effect is run without its post-commit context", async () => {
    const run = createOperationRunContext(createOperationContext({ persistence: fakeProvider().root, runtimeCapabilities }))
    const inner = vi.fn(async () => undefined)
    await run.addEffect(commitOnlyEffect({ name: "needs-context", run: inner }))
    await expect(run.bestEffortEffects[0]!.execute()).rejects.toThrow(ConfigurationError)
    expect(inner).not.toHaveBeenCalled()
    run.dispose()
  })
})

describe("effect typing is core-issued: forged descriptors are refused in every mode", () => {
  const forgeries = (): Array<[string, unknown]> => {
    const issued = commitOnlyEffect({ name: "notify", run: async () => { throw new Error("forged effect ran") } })
    return [
      ["a literal", { kind: "framework.operation-effect", effectKind: "commit-only", name: "notify", run: async () => { throw new Error("forged effect ran") } }],
      ["a spread copy", { ...issued }],
      ["a JSON round trip", JSON.parse(JSON.stringify(issued))],
      ["a cast string", "commit-only" as unknown],
      ["a bare function", async () => { throw new Error("forged effect ran") }],
    ]
  }

  it.each([false, true])("addEffect refuses each forgery (strictEffectTyping %s) and none of them runs", async (strict) => {
    const { root } = fakeProvider()
    for (const [label, forged] of forgeries()) {
      const definition = mutation({
        key: `forged-${label}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
        execute: async ({ operation }) => { await operation.addEffect(forged as OperationEffect); return 1 },
      })
      await expect(runOperation({ operation: environment(root, { strictEffectTyping: strict }), definition, input: {} }), label).rejects.toBeInstanceOf(UntypedEffectError)
    }
  })
})

describe("strictEffectTyping", () => {
  it("is on by default: an unset environment refuses an untyped effect and it never runs", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const definition = mutation({
      key: "default-strict", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => { operation.addBestEffortEffect("notify", async () => { ran.push("notify") }); return 1 },
    })
    const unset = createStrictOperationContext({ persistence: root, runtimeCapabilities, requireMutationPlan: false })
    expect(Object.hasOwn(unset, "strictEffectTyping")).toBe(true)
    const error = await runOperation({ operation: unset, definition, input: {} }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UntypedEffectError)
    expect(error).toMatchObject({ code: "UNTYPED_EFFECT", details: { effectName: "notify" } })
    expect(ran).toEqual([])
  })

  it("an explicit false opts out: the untyped effect runs once after commit", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const definition = mutation({
      key: "legacy", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => { operation.addBestEffortEffect("notify", async () => { ran.push("notify") }); return 1 },
    })
    await runOperation({ operation: environment(root, { strictEffectTyping: false }), definition, input: {} })
    expect(ran).toEqual(["notify"])
  })

  it("nested operations inherit the default and an explicit false", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const untypedChild = mutation<string, string>({
      key: "untyped-child-inherit", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation, input }) => { operation.addBestEffortEffect("legacy", async () => { ran.push("legacy") }); return input },
    })
    const parent = mutation({
      key: "parent-inherit", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => operation.invoke(untypedChild, "y"),
    })
    const unset = createStrictOperationContext({ persistence: root, runtimeCapabilities, requireMutationPlan: false })
    await expect(runOperation({ operation: unset, definition: parent, input: {} })).rejects.toBeInstanceOf(UntypedEffectError)
    expect(ran).toEqual([])
    await expect(runOperation({ operation: environment(root, { strictEffectTyping: false }), definition: parent, input: {} })).resolves.toBe("y")
    expect(ran).toEqual(["legacy"])
  })

  it("refuses an untyped effect before it is registered, with a typed error that names the effect", async () => {
    const { root } = fakeProvider()
    const definition = mutation({
      key: "strict-untyped", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => { operation.addBestEffortEffect("notify", async () => undefined); return 1 },
    })
    const error = await runOperation({ operation: environment(root, { strictEffectTyping: true }), definition, input: {} }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UntypedEffectError)
    expect(error).toMatchObject({ code: "UNTYPED_EFFECT", details: { effectName: "notify" } })
  })

  it("only an explicit false opts out", () => {
    const flags = [undefined, true, 0 as never, "false" as never, null as never, false].map((strictEffectTyping) => createOperationRunContext(createStrictOperationContext({ persistence: fakeProvider().root, runtimeCapabilities, requireMutationPlan: false, ...(strictEffectTyping !== undefined ? { strictEffectTyping } : {}) })).strictEffectTyping)
    expect(flags).toEqual([true, true, true, true, true, false])
    // A hand-built environment that omits the flag resolves strict when the run context is built; a nested run inherits it.
    const bareEnvironment: Record<string, unknown> = { ...createStrictOperationContext({ persistence: fakeProvider().root, runtimeCapabilities, requireMutationPlan: false }), strictEffectTyping: undefined }
    const run = createOperationRunContext(bareEnvironment as never)
    expect(run.strictEffectTyping).toBe(true)
    expect(() => run.addBestEffortEffect("x", async () => undefined)).toThrow(UntypedEffectError)
    expect(createOperationRunContext({ ...bareEnvironment, strictEffectTyping: false } as never).strictEffectTyping).toBe(false)
  })

  it("accepts typed effects, durable effects, durable outbox records and core's own audit effect", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const audited: string[] = []
    const human = { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
    const scope = { kind: "platform", platformKey: "test" } as const
    const request = { requestId: "r1", identity: { actor: human, subject: human }, scope, scopeId: "fscope:v1:eyJraW5kIjoicGxhdGZvcm0iLCJwbGF0Zm9ybUtleSI6InRlc3QifQ" } as never
    const definition = mutation({
      key: "strict-typed", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      audit: { action: "strict.write", resourceType: "row", resolveResourceId: () => "r1" },
      execute: async ({ operation }) => {
        await operation.addEffect(retrySafeEffect({ name: "warm", run: async () => { ran.push("warm") } }))
        await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { ran.push("notify") } }))
        return 1
      },
    })
    await runOperation({ operation: { ...environment(root, { strictEffectTyping: true, auditSink: { write: async (record) => { audited.push(record.action) } } }), request }, definition, input: {} })
    expect(ran).toEqual(["warm", "notify"])
    expect(audited).toEqual(["strict.write"])
  })

  it("refuses an untyped effect from a post-commit context, and accepts a typed one", async () => {
    const { root } = fakeProvider()
    const ran: string[] = []
    const definition = mutation({
      key: "strict-post-commit", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => {
        await operation.addEffect(commitOnlyEffect({
          name: "outer",
          run: async (post) => {
            expect(() => post.addBestEffortEffect("untyped", async () => { ran.push("untyped") })).toThrow(UntypedEffectError)
            await post.addEffect(commitOnlyEffect({ name: "typed", run: async () => { ran.push("typed") } }))
          },
        }))
        return 1
      },
    })
    const outcome = await runOperationDetailed({ operation: environment(root, { strictEffectTyping: true }), definition, input: {} })
    expect(outcome.postCommitEffectFailures).toBeUndefined()
    expect(ran).toEqual(["typed"])
  })

  it("is inherited by a joined nested operation, whose commit-only effects run once after the root commits", async () => {
    const { root, log } = fakeProvider()
    const ran: string[] = []
    let childCalls = 0
    let rootCalls = 0
    const child = mutation<string, string>({
      key: "child", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation, input }) => {
        childCalls++
        await operation.addEffect(retrySafeEffect({ name: "child-warm", run: async () => { ran.push(`child-warm-${childCalls}`) } }))
        await operation.addEffect(commitOnlyEffect({ name: "child-notify", run: async () => { ran.push(`child-notify-${childCalls}`); log.push("child-notify") } }))
        return input
      },
    })
    const untypedChild = mutation<string, string>({
      key: "untyped-child", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation, input }) => { operation.addBestEffortEffect("legacy", async () => undefined); return input },
    })
    const parent = mutation({
      key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        rootCalls++
        const value = await operation.invoke(child, "x")
        if (rootCalls === 1) throw deadlock()
        return value
      },
    })
    const strict = environment(root, { strictEffectTyping: true })
    await expect(runOperation({ operation: strict, definition: parent, input: {} })).resolves.toBe("x")
    // The child ran in both root attempts; only the committed attempt's commit-only effect survived, once.
    expect(ran).toEqual(["child-warm-1", "child-warm-2", "child-notify-2"])
    expect(log.indexOf("child-notify")).toBeGreaterThan(log.indexOf("commit 2"))
    const rejecting = mutation({
      key: "parent-untyped", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: plain,
      execute: async ({ operation }) => operation.invoke(untypedChild, "y"),
    })
    await expect(runOperation({ operation: strict, definition: rejecting, input: {} })).rejects.toBeInstanceOf(UntypedEffectError)
  })
})

describe("differential: a typed commit-only effect behaves exactly like the untyped best-effort effect", () => {
  async function trace(register: (operation: MutationOperationContext, label: string, fail: boolean, log: string[]) => Promise<void>) {
    const { root } = fakeProvider({ commitFailures: [new TransactionRolledBackError("rolled back", undefined, "deadlock")] })
    const log: string[] = []
    const failures: unknown[] = []
    let attempt = 0
    const definition = mutation({
      key: "differential", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: retrying(3),
      execute: async ({ operation }) => {
        attempt++
        await register(operation, `a${attempt}-one`, false, log)
        await register(operation, `a${attempt}-two`, true, log)
        await register(operation, `a${attempt}-three`, false, log)
        return attempt
      },
    })
    const outcome = await runOperationDetailed({ operation: environment(root, { onCommittedEffectFailure: (failure) => { failures.push([failure.phase, failure.effectName, failure.errorType]) } }), definition, input: {} })
    return { log, failures, result: outcome.result, recorded: outcome.postCommitEffectFailures?.map((failure) => [failure.phase, failure.effectName]) }
  }

  it("agrees on execution order, retry discarding, failure reporting and the outcome", async () => {
    const legacy = await trace(async (operation, label, fail, log) => { operation.addBestEffortEffect(label, async () => { log.push(label); if (fail) throw new Error("x") }) })
    const typed = await trace((operation, label, fail, log) => operation.addEffect(commitOnlyEffect({ name: label, run: async () => { log.push(label); if (fail) throw new Error("x") } })))
    expect(typed).toEqual(legacy)
    expect(typed.log).toEqual(["a2-one", "a2-two", "a2-three"])
    expect(typed.failures).toEqual([["bestEffort", "a2-two", "Error"]])
  })
})

describe("the post-commit context wrapper", () => {
  it("is frozen and exposes addEffect", () => {
    const run = createOperationRunContext(createOperationContext({ persistence: fakeProvider().root, runtimeCapabilities }))
    const post = createPostCommitOperationContext(run)
    expect(Object.isFrozen(post)).toBe(true)
    expect(typeof post.addEffect).toBe("function")
    run.dispose()
  })
})
