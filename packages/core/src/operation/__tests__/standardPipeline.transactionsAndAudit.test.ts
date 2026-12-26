import { describe, expect, it, vi } from "vitest"
import { runOperation, runOperationDetailed } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import { createExecutionDeadline } from "../deadline"
import {
  AuditSinkMissingError,
  ConfigurationError,
  OutboxSinkMissingError,
  RetryablePersistenceError,
  RuntimeCapabilityError,
  ValidationError,
  createAnonymousPrincipal,
  encodeExecutionScopeId,
  type Principal,
  type RequestContext,
} from "../../domain"
import { TransactionRolledBackError } from "../../domain/errors"
import type { InteractiveTransactionProvider, PersistenceProvider, TransactionOptions } from "../../persistence/provider"
import type { RuntimeCapabilities } from "../../bootstrap/runtimeCapabilities"
import { createAuthorizedExecutionPlan } from "../../security"
import { canonicalJsonString } from "../../serialization"

// These tests exercise pipeline mechanics, not mutation authority: their authorizers allow without a plan, so
// they opt out of the strict default (strict authority is covered by mutationAuthorityPlan.test.ts).
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })

const baseCapabilities = {
  interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false,
  jsonQueries: false, exactDecimal: false, persistentConnection: false,
  maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000,
}

function txProvider(extraCapabilities: Record<string, unknown> = {}): InteractiveTransactionProvider {
  const self: InteractiveTransactionProvider = {
    dialect: "memory",
    capabilities: { ...baseCapabilities, ...extraCapabilities } as InteractiveTransactionProvider["capabilities"],
    repository: () => { throw new Error("not used") },
    runInTransaction: async (work) => work(self),
  }
  return self
}

function recordingProvider(extraCapabilities: Record<string, unknown> = {}) {
  const calls: Array<TransactionOptions | undefined> = []
  const self: InteractiveTransactionProvider = {
    dialect: "memory",
    capabilities: { ...baseCapabilities, ...extraCapabilities } as InteractiveTransactionProvider["capabilities"],
    repository: () => { throw new Error("not used") },
    runInTransaction: (async (work: (scoped: InteractiveTransactionProvider) => Promise<unknown>, options?: TransactionOptions) => {
      calls.push(options)
      return work(self)
    }) as InteractiveTransactionProvider["runInTransaction"],
  }
  return { provider: self, calls }
}

function plainProvider(): PersistenceProvider {
  return {
    dialect: "memory",
    capabilities: { ...baseCapabilities, interactiveTransactions: false } as PersistenceProvider["capabilities"],
    repository: () => { throw new Error("not used") },
  }
}

const runtimeCapabilities: RuntimeCapabilities = { deferredExecution: true, cache: true }
const allow = { authorize: async () => ({ allowed: true }) }
const fixedNow = new Date("2026-09-10T00:00:00.000Z")

function requestContext(args: { actorId?: string; tenantId?: string } = {}): RequestContext {
  const actor: Principal = args.actorId
    ? { id: args.actorId, kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
    : createAnonymousPrincipal()
  const scope = args.tenantId
    ? { kind: "tenant", tenantId: args.tenantId } as const
    : { kind: "application", applicationKey: "operation-tests" } as const
  return {
    requestId: "request-1",
    correlationId: "correlation-1",
    identity: { actor, subject: actor },
    scope,
    scopeId: encodeExecutionScopeId(scope),
    authority: {
      identity: { actor, subject: actor },
      correlationId: "correlation-1",
      grant: {
        grantId: "test:correlation-1",
        source: { kind: "route", routeKey: "operation-test" },
        target: { scope, scopeId: encodeExecutionScopeId(scope) },
        purpose: "operation-test",
        reason: "test fixture",
        issuedAt: "2026-09-10T00:00:00.000Z",
        policy: { policyKey: "operation-test", policyVersion: 1, policyDigest: "test", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" },
        delegationChain: [],
        impersonation: { kind: "none" },
      },
    },
    route: { routeKey: "operation-test", definitionVersion: 1, operationKey: "m" },
    signal: new AbortController().signal,
  } as never
}

function environment(overrides: Record<string, unknown> = {}) {
  return createOperationContext({
    persistence: txProvider(),
    runtimeCapabilities,
    request: requestContext({ actorId: "user-1", tenantId: "tenant-1" }),
    clock: { now: () => fixedNow },
    idGenerator: () => "id-1",
    ...overrides,
  } as never)
}

function mutation(extra: Record<string, unknown> = {}): never {
  return {
    key: "m", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow,
    atomicity: { kind: "standard", mode: "required" },
    execute: async () => ({ ok: true }),
    ...extra,
  } as never
}

function read(extra: Record<string, unknown> = {}): never {
  return { key: "m", kind: "read", exposure: "public", execute: async () => ({ value: 1 }), ...extra } as never
}

describe("transaction support and capabilities", () => {
  it("rejects required atomicity and transaction execution without interactive transactions", async () => {
    await expect(runOperation({ operation: environment({ persistence: plainProvider() }), definition: mutation(), input: {} })).rejects.toThrow(
      new ConfigurationError("Operation m requires interactive transactions."),
    )
    await expect(runOperation({
      operation: environment({ persistence: plainProvider() }),
      definition: read({ atomicity: { kind: "standard", mode: "preferred" }, execution: { kind: "transaction" } }),
      input: {},
    })).rejects.toThrow(new ConfigurationError("Operation m refused: it declares an execution mode that needs interactive transactions, which its persistence provider lacks. Fix: bind a transactional provider, or remove the execution settings."))
  })

  it("requires every declared runtime capability", async () => {
    await expect(runOperation({
      operation: environment({ runtimeCapabilities: { deferredExecution: true, cache: false } }),
      definition: read({ requiredRuntimeCapabilities: ["cache"] }),
      input: {},
    })).rejects.toThrow(RuntimeCapabilityError)
  })

  it("reports preferred operations that run without a transaction", async () => {
    const emit = vi.fn()
    await expect(runOperation({
      operation: environment({ persistence: plainProvider(), telemetry: { emit } }),
      definition: read({ atomicity: { kind: "standard", mode: "preferred" } }),
      input: {},
    })).resolves.toEqual({ value: 1 })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ name: "operation.transaction.unavailable", severity: "warn" }))
  })

  it("does not open a transaction for operations without atomicity", async () => {
    const { provider, calls } = recordingProvider()
    await expect(runOperation({ operation: environment({ persistence: provider }), definition: read(), input: {} })).resolves.toEqual({ value: 1 })
    expect(calls).toHaveLength(0)
  })

  it("opens read-only transactions for reads and forwards mutation transaction options", async () => {
    const { provider, calls } = recordingProvider()
    await runOperation({ operation: environment({ persistence: provider }), definition: read({ atomicity: { kind: "standard", mode: "required" } }), input: {} })
    expect(calls[0]).toEqual({ accessMode: "read only", io: expect.anything() })
    await runOperation({
      operation: environment({ persistence: provider }),
      definition: mutation({ atomicity: { kind: "standard", mode: "required", transactionOptions: { isolationLevel: "serializable" } } }),
      input: {},
    })
    expect(calls[1]).toEqual({ isolationLevel: "serializable", io: expect.anything() })
  })

  it("bounds transactions by the remaining deadline only when the provider can enforce it", async () => {
    const deadline = createExecutionDeadline(new Date(fixedNow.getTime() + 5_000))
    const timed = recordingProvider({ transactionTimeouts: true })
    await runOperation({ operation: environment({ persistence: timed.provider, deadline }), definition: mutation(), input: {} })
    expect(timed.calls[0]).toEqual({ timeoutMs: 5_000, io: expect.anything() })

    await runOperation({
      operation: environment({ persistence: timed.provider, deadline }),
      definition: mutation({ atomicity: { kind: "standard", mode: "required", transactionOptions: { timeoutMs: 2_000 } } }),
      input: {},
    })
    expect(timed.calls[1]).toEqual({ timeoutMs: 2_000, io: expect.anything() })

    await runOperation({
      operation: environment({ persistence: timed.provider, deadline }),
      definition: mutation({ atomicity: { kind: "standard", mode: "required", transactionOptions: { timeoutMs: 9_000 } } }),
      input: {},
    })
    expect(timed.calls[2]).toEqual({ timeoutMs: 5_000, io: expect.anything() })

    // A database takes at most 2^31 - 1 ms, and a deadline may be further away.
    const far = createExecutionDeadline(new Date(deadline.expiresAt.getTime() + 2 ** 31))
    await runOperation({ operation: environment({ persistence: timed.provider, deadline: far }), definition: mutation(), input: {} })
    expect(timed.calls[3]).toEqual({ timeoutMs: 2 ** 31 - 1, io: expect.anything() })

    const untimed = recordingProvider()
    await runOperation({ operation: environment({ persistence: untimed.provider, deadline }), definition: mutation(), input: {} })
    // Without the timeout capability the transaction still carries the run's `io`, and nothing else.
    expect(untimed.calls[0]).toEqual({ io: expect.anything() })
  })
})

describe("audit and outbox preflight", () => {
  it("rejects a required audit that would use best-effort delivery", async () => {
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", required: true } }),
      input: {},
    })).rejects.toThrow(new ConfigurationError('Operation m refused: required audit cannot use best-effort delivery, which can drop entries. Fix: use an atomic or durable audit guarantee, or set audit.required to false.'))
  })

  it("requires a transactional audit sink factory for atomic audits", async () => {
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic" } }),
      input: {},
    })).rejects.toThrow(new AuditSinkMissingError('Audit "records.write" refused: no transactional audit sink is bound, so the entry could not commit with the change. Fix: bind a transactional audit sink factory when composing the runtime.'))
  })

  it("requires an outbox sink for durable audits on required atomicity", async () => {
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "durable" } }),
      input: {},
    })).rejects.toThrow(new OutboxSinkMissingError('Audit "records.write" refused: no outbox sink is bound, so the audit message could not be staged. Fix: bind an outbox sink factory when composing the runtime.'))
  })

  it("requires a best-effort audit sink for required-false best-effort audits only when they are required", async () => {
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r" } }),
      input: {},
    })).rejects.toThrow(new AuditSinkMissingError('Audit "records.write" refused: no audit sink is bound. Fix: bind an audit sink when composing the runtime, or set audit.required to false.'))
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", required: false } }),
      input: {},
    })).resolves.toEqual({ ok: true })
    // required: false skips preflight, but the transactional write still needs its factory.
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic", required: false } }),
      input: {},
    })).rejects.toThrow("Transactional audit refused: no audit sink factory is bound, so the entry could not commit with the change. Fix: bind a transactional audit sink factory when composing the runtime.")
  })

  it("requires outbox audits to run on required atomicity", async () => {
    await expect(runOperation({
      operation: environment({ outboxSinkFactory: { create: () => ({ append: async () => undefined }) } }),
      definition: read({
        atomicity: { kind: "standard", mode: "preferred" },
        audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "durable", fallbackAuditGuarantee: "best-effort" },
      }),
      input: {},
    })).rejects.toThrow(new ConfigurationError('Audit "records.write" refused: outbox audit requires required standard atomicity, which this operation lacks. Fix: declare atomicity { kind: "standard", mode: "required" }, or choose another audit guarantee.'))
  })

  it("rejects durable audits without transactions unless explicitly allowed to fall back", async () => {
    await expect(runOperation({
      operation: environment({ persistence: plainProvider() }),
      definition: read({ audit: { action: "records.read", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "durable", fallbackAuditGuarantee: "best-effort" } }),
      input: {},
    })).rejects.toThrow(new ConfigurationError("Outbox audit requires interactive transactions."))
    await expect(runOperation({
      operation: environment({ persistence: plainProvider() }),
      definition: read({ audit: { action: "records.read", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "durable", fallbackAuditGuarantee: "best-effort", required: false } }),
      input: {},
    })).resolves.toEqual({ value: 1 })
  })

  it("never writes an outbox audit outside a transaction when the provider has transactions but the run opens none", async () => {
    const audit = { action: "records.read", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "durable", required: false }
    // With the declared fallback, the audit is delivered best-effort and the outbox is untouched.
    const append = vi.fn(async () => undefined)
    const write = vi.fn(async (_record: unknown) => undefined)
    await expect(runOperation({
      operation: environment({ outboxSinkFactory: { create: () => ({ append }) }, auditSink: { write } }),
      definition: read({ audit: { ...audit, fallbackAuditGuarantee: "best-effort" } }),
      input: {},
    })).resolves.toEqual({ value: 1 })
    expect(append).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledTimes(1)
    // Without a fallback the definition is refused, and nothing is appended.
    await expect(runOperation({
      operation: environment({ outboxSinkFactory: { create: () => ({ append }) }, auditSink: { write } }),
      definition: read({ audit }),
      input: {},
    })).rejects.toThrow(new ConfigurationError("Durable audit requires required standard atomicity for operation m."))
    expect(append).not.toHaveBeenCalled()
  })

  it("requires an outbox sink and required atomicity for required outboxes", async () => {
    await expect(runOperation({ operation: environment(), definition: mutation({ outbox: { required: true } }), input: {} })).rejects.toThrow(
      new ConfigurationError('Required outbox refused: it needs required standard atomicity and an outbox sink, and one is missing. Fix: declare atomicity { kind: "standard", mode: "required" } and bind an outbox sink factory.'),
    )
  })
})

describe("a best-effort audit sink that never answers", () => {
  it("holds the finished operation back for five seconds, then is reported as a failed effect", async () => {
    vi.useFakeTimers()
    try {
      const events: { name: string; attributes?: Record<string, unknown> }[] = []
      const audit = { action: "records.read", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "best-effort", required: false }
      let answered = false
      const run = runOperation({
        operation: environment({ auditSink: { write: () => new Promise<void>(() => undefined) }, telemetry: { emit: (event: never) => { events.push(event) } } }),
        definition: read({ audit }),
        input: {},
      }).then((result) => { answered = true; return result })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(answered).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(run).resolves.toEqual({ value: 1 })
      expect(events.find((event) => event.name === "operation.effect.failure")?.attributes).toMatchObject({ effectName: "audit-write", errorType: "TimeoutError" })
    } finally { vi.useRealTimers() }
  })
})

describe("audit record construction", () => {
  it("writes a transactional audit record with extracted old and new values", async () => {
    const write = vi.fn(async (_record: unknown) => undefined)
    const create = vi.fn(() => ({ write }))
    const operation = environment({ auditSinkFactory: { create } })
    await runOperation({
      operation,
      definition: mutation({
        audit: {
          action: "records.update", resourceType: "record", resolveResourceId: ({ result }: { result: { ok: boolean } }) => `res-${String(result.ok)}`,
          auditGuarantee: "atomic",
          extractOldValue: ({ input }: { input: { id: string } }) => ({ previous: input.id }),
          extractNewValue: ({ result }: { result: { ok: boolean } }) => ({ current: result.ok }),
        },
        execute: async () => ({ ok: true }),
      }),
      input: { id: "old" },
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith({
      id: "id-1",
      occurredAt: fixedNow,
      actor: expect.objectContaining({ id: "user-1" }),
      action: "records.update",
      resourceType: "record",
      resourceId: "res-true",
      tenantId: "tenant-1",
      oldValue: { previous: "old" },
      newValue: { current: true },
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it("records null values, a null tenant for application scope, and empty objects for missing extracts", async () => {
    const write = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({ request: requestContext({ actorId: "user-1" }), auditSinkFactory: { create: () => ({ write }) } }),
      definition: mutation({ audit: { action: "records.plain", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic" } }),
      input: {},
    })
    expect(write.mock.calls[0]?.[0]).toMatchObject({ tenantId: null, oldValue: null, newValue: null })

    const writeEmpty = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({ auditSinkFactory: { create: () => ({ write: writeEmpty }) } }),
      definition: mutation({
        audit: {
          action: "records.empty", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic",
          extractOldValue: () => undefined,
          extractNewValue: () => undefined,
        },
      }),
      input: {},
    })
    expect(writeEmpty.mock.calls[0]?.[0]).toMatchObject({ oldValue: {}, newValue: {} })
  })

  it("audit valueLimits bound the recorded value for the default sanitizer, and the default keeps today's limits", async () => {
    const recorded = async (valueLimits?: { maxNodes: number }) => {
      const write = vi.fn(async (_record: unknown) => undefined)
      await runOperation({
        operation: environment({ auditSinkFactory: { create: () => ({ write }) } }),
        definition: mutation({
          audit: {
            action: "records.limited", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic",
            extractNewValue: () => ({ items: [1, 2, 3, 4, 5, 6] }),
            ...(valueLimits ? { valueLimits } : {}),
          },
        }),
        input: {},
      })
      return (write.mock.calls[0]?.[0] as { newValue: unknown }).newValue
    }
    expect(await recorded()).toEqual({ items: [1, 2, 3, 4, 5, 6] })
    expect(await recorded({ maxNodes: 4 })).toEqual({ items: [1, 2, "[truncated]"] })
  })

  it("applies the configured audit sanitizer to extracted values", async () => {
    const write = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({
        auditSinkFactory: { create: () => ({ write }) },
        auditSanitizer: (value: Record<string, unknown>) => ({ ...value, sanitized: true }),
      }),
      definition: mutation({
        audit: {
          action: "records.sanitized", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic",
          extractNewValue: () => ({ name: "n" }),
        },
      }),
      input: {},
    })
    expect(write.mock.calls[0]?.[0]).toMatchObject({ newValue: { name: "n", sanitized: true } })
  })

  it("queues an outbox audit record keyed by operation and action", async () => {
    const append = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({ outboxSinkFactory: { create: () => ({ append }) } }),
      definition: mutation({
        audit: { action: "records.outbox", resourceType: "record", resolveResourceId: () => "res-9", auditGuarantee: "durable" },
      }),
      input: {},
    })
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      kind: "internal",
      type: "framework.audit.write",
      version: 1,
      tenantId: "tenant-1",
      aggregateType: "record",
      aggregateId: "res-9",
      idempotencyKey: expect.stringMatching(/^audit:.+:records\.outbox$/),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it("queues the audit record as JSON, which is all an outbox store accepts", async () => {
    const append = vi.fn(async (_record: { payload: unknown }) => undefined)
    await runOperation({
      operation: environment({ outboxSinkFactory: { create: () => ({ append }) }, auditSanitizer: (value: Record<string, unknown>) => value }),
      definition: mutation({
        audit: { action: "records.outbox", resourceType: "record", resolveResourceId: () => "res-9", auditGuarantee: "durable", extractNewValue: () => ({ due: fixedNow, note: undefined, n: 1 }) },
      }),
      input: {},
    })
    const { payload } = append.mock.calls[0]![0]
    expect(payload).toMatchObject({ action: "records.outbox", occurredAt: fixedNow.toISOString(), newValue: { due: fixedNow.toISOString(), n: 1 } })
    // What the outbox stores fingerprint an event with; it throws for a Date or an undefined member.
    expect(JSON.parse(canonicalJsonString(payload))).toEqual(payload)
  })

  it("writes best-effort audit records after commit to the audit sink", async () => {
    const write = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({ auditSink: { write } }),
      definition: mutation({ audit: { action: "records.best", resourceType: "record", resolveResourceId: () => "res-b" } }),
      input: {},
    })
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ action: "records.best", resourceId: "res-b", id: "id-1" }))
  })
})

describe("transaction retry", () => {
  it("does not retry without a policy", async () => {
    const { provider, calls } = recordingProvider()
    let attempts = 0
    await expect(runOperation({
      operation: environment({ persistence: provider }),
      definition: mutation({ execute: async () => { attempts += 1; throw new RetryablePersistenceError("busy") } }),
      input: {},
    })).rejects.toThrow(RetryablePersistenceError)
    expect(attempts).toBe(1)
    expect(calls).toHaveLength(1)
  })

  it("retries a rolled-back attempt until success within the attempt budget", async () => {
    let attempts = 0
    await expect(runOperation({
      operation: environment(),
      definition: mutation({
        atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 3, on: ["deadlock"], backoff: { initialMs: 1, maxMs: 1, jitter: "none" } } },
        execute: async () => {
          attempts += 1
          if (attempts < 3) throw new RetryablePersistenceError("busy", undefined, "deadlock")
          return { ok: attempts }
        },
      }),
      input: {},
    })).resolves.toEqual({ ok: 3 })
    expect(attempts).toBe(3)
  })

  it("rethrows the last retryable error once the attempt budget is spent", async () => {
    let attempts = 0
    await expect(runOperation({
      operation: environment(),
      definition: mutation({
        atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 1, maxMs: 1, jitter: "none" } } },
        execute: async () => { attempts += 1; throw new RetryablePersistenceError(`busy-${attempts}`, undefined, "deadlock") },
      }),
      input: {},
    })).rejects.toThrow("busy-2")
    expect(attempts).toBe(2)
  })

  it("does not retry non-retryable errors even with a policy", async () => {
    let attempts = 0
    await expect(runOperation({
      operation: environment(),
      definition: mutation({
        atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 4, on: ["deadlock"] } },
        execute: async () => { attempts += 1; throw new ValidationError("bad input") },
      }),
      input: {},
    })).rejects.toThrow(ValidationError)
    expect(attempts).toBe(1)
  })

  it("does not retry an unclassified retryable error: only the classifications the operation lists are replayed", async () => {
    let attempts = 0
    await expect(runOperation({
      operation: environment(),
      definition: mutation({
        atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 4, on: ["deadlock"] } },
        execute: async () => { attempts += 1; throw new RetryablePersistenceError("busy") },
      }),
      input: {},
    })).rejects.toThrow(RetryablePersistenceError)
    expect(attempts).toBe(1)
  })
})

describe("execution flow", () => {
  it("rejects a plan whose dynamic facts need a revalidator that the operation lacks", async () => {
    const operationPlan = createAuthorizedExecutionPlan({
      identity: { actor: { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }, subject: { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } } },
      scope: { kind: "application", applicationKey: "operation-tests" }, action: "records.write", operationKind: "mutation",
      readableFields: new Set(["ok"]), writableFields: new Set(["status"]), obligations: [],
      dynamicFacts: [{ factKey: "membership", version: "1", observedAt: "2026-09-10T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "membership" } }],
      policy: { key: "policy", version: 1, digest: "a".repeat(64) },
    } as never)
    const authorization = { authorize: async () => ({ allowed: true, plan: operationPlan }) }
    await expect(runOperation({
      operation: environment({ request: requestContext({ actorId: "user-1" }) }),
      definition: mutation({ authorization }),
      input: {},
    })).rejects.toThrow(new ConfigurationError("Authorization plan requires a dynamic-fact revalidator."))

    const revalidate = vi.fn(async () => true)
    await expect(runOperation({
      operation: environment({ request: requestContext({ actorId: "user-1" }), authorizationFactRevalidator: { revalidate } }),
      definition: mutation({ authorization }),
      input: {},
    })).resolves.toEqual({ ok: true })
    expect(revalidate).toHaveBeenCalledWith(expect.objectContaining({ operationId: expect.any(String) }))
  })

  it("masks the result under the authorization plan obligations", async () => {
    const readPlan = createAuthorizedExecutionPlan({
      identity: { actor: { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }, subject: { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } } },
      scope: { kind: "application", applicationKey: "operation-tests" }, action: "records.read", operationKind: "read",
      readableFields: new Set(["value", "secret"]), writableFields: new Set(), obligations: [{ kind: "mask", field: "secret", strategy: "redact" }],
      dynamicFacts: [], policy: { key: "policy", version: 1, digest: "a".repeat(64) },
    } as never)
    await expect(runOperation({
      operation: environment({ request: requestContext({ actorId: "user-1" }) }),
      definition: read({
        authorization: { authorize: async () => ({ allowed: true, plan: readPlan }) },
        execute: async () => ({ value: 1, secret: "s3cr3t" }),
      }),
      input: {},
    })).resolves.toEqual({ value: 1, secret: "[REDACTED]" })
  })

  it("runs commit markers with the final result before the transaction commits", async () => {
    const commit = vi.fn(async (_record: unknown) => undefined)
    const persistence = txProvider()
    await runOperation({
      operation: environment({ persistence, commitMarkers: [{ name: "fence", commit }, { name: "no-commit" }] }),
      definition: mutation({ execute: async () => ({ ok: "marked" }) }),
      input: {},
    })
    expect(commit).toHaveBeenCalledWith({ ok: "marked" }, expect.anything())
  })

  it("reports after-commit and business-result failures without failing the committed operation", async () => {
    const failures: Array<{ phase: string; effectName: string }> = []
    const onBusinessResult = vi.fn(async () => { throw new Error("business boom") })
    const detailed = await runOperationDetailed({
      operation: environment({ onCommittedEffectFailure: (failure: { phase: string; effectName: string }) => { failures.push({ phase: failure.phase, effectName: failure.effectName }) } }),
      definition: mutation({
        afterCommit: [async () => { throw new Error("after boom") }],
        execute: async () => ({ ok: true }),
      }),
      input: {},
      onBusinessResult,
    } as never)
    expect(detailed.result).toEqual({ ok: true })
    expect(onBusinessResult).toHaveBeenCalledTimes(1)
    expect(failures.map((failure) => failure.phase)).toEqual(expect.arrayContaining(["onBusinessResult", "afterCommit"]))
  })
})

describe("audit reason", () => {
  const audit = (extra: Record<string, unknown> = {}) => ({ action: "a", resourceType: "r", resolveResourceId: () => "1", resolveReason: ({ input }: { input: { why?: string } }) => input.why, reasonRequired: true, auditGuarantee: "atomic", ...extra })
  const run = (definition: never, input: unknown, overrides: Record<string, unknown> = {}) => runOperation({ operation: environment(overrides), definition, input })

  it("puts the reason on the record, and omits the property without one", async () => {
    const written: Record<string, unknown>[] = []
    const auditSinkFactory = { create: () => ({ write: async (entry: Record<string, unknown>) => { written.push(entry) } }) }
    await run(mutation({ audit: audit() }), { why: "  review  " }, { auditSinkFactory })
    await run(mutation({ audit: audit({ reasonRequired: false }) }), {}, { auditSinkFactory })
    expect(written[0]!.reason).toBe("review")
    expect(Object.hasOwn(written[1]!, "reason")).toBe(false)
  })

  it("refuses a missing or invalid reason before the transaction and the business write", async () => {
    for (const input of [{}, { why: "" }]) {
      const { provider, calls } = recordingProvider()
      const execute = vi.fn(async () => ({ ok: true }))
      await expect(run(mutation({ audit: audit(), execute }), input, { persistence: provider, auditSinkFactory: { create: () => ({ write: async () => {} }) } })).rejects.toThrow(ValidationError)
      expect(execute).not.toHaveBeenCalled()
      expect(calls).toHaveLength(0)
    }
  })

  it("refuses reasonRequired without resolveReason when the definition runs", async () => {
    await expect(run(mutation({ audit: audit({ resolveReason: undefined }) }), {})).rejects.toThrow(ConfigurationError)
  })
})

describe("standard pipeline audit reveal", () => {
  it("keeps a revealed field and redacts the others", async () => {
    const write = vi.fn(async (_record: unknown) => undefined)
    await runOperation({
      operation: environment({ auditSink: { write } }),
      definition: mutation({ audit: { action: "records.reveal", resourceType: "record", resolveResourceId: () => "r", fieldClassification: { legalName: "reveal" }, extractNewValue: () => ({ legalName: "Acme 2026-04-01", email: "a@example.test" }) } }),
      input: {},
    })
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ newValue: { legalName: "Acme 2026-04-01", email: "[redacted]" } }))
  })

  it("refuses, before running, a revealed field whose name looks like a credential", async () => {
    const execute = vi.fn()
    await expect(runOperation({
      operation: environment(),
      definition: mutation({ execute, audit: { action: "a", resourceType: "record", resolveResourceId: () => "r", fieldClassification: { apiKey: "reveal" } } }),
      input: {},
    })).rejects.toThrow(/looks like a credential/)
    expect(execute).not.toHaveBeenCalled()
  })
})
