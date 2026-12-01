import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ForbiddenError, encodeExecutionScopeId, type Principal, type RequestContext } from "../../domain"
import type { AtomicBatchPlan, AtomicBatchProvider, AtomicBatchResult, InteractiveTransactionProvider, PersistenceProvider } from "../../persistence"
import type { RuntimeCapabilities } from "../../bootstrap/runtimeCapabilities"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan, isAuthorizedExecutionPlan, isUnrestrictedMutationPlan } from "../../security"
import { createOperationContext, createOperationRunContext } from "../operationContext"
import { runOperation } from "../operationPipeline"
import type { AuthorizationDecision } from "../operationDefinition"

const runtimeCapabilities: RuntimeCapabilities = { deferredExecution: false, cache: false }
const principal: Principal = {
  id: "user-1",
  kind: "human",
  authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" },
}
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const scopeId = encodeExecutionScopeId(scope)
const identity = { actor: principal, subject: principal }

function request(operationKey: string): RequestContext {
  return {
    requestId: "request-1",
    correlationId: "correlation-1",
    identity,
    scope,
    scopeId,
    authority: {
      identity,
      correlationId: "correlation-1",
      grant: {
        grantId: "grant-1",
        source: { kind: "route", routeKey: operationKey },
        target: { scope, scopeId },
        purpose: "test",
        reason: "test",
        issuedAt: "2026-09-10T00:00:00.000Z",
        policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" },
        delegationChain: [],
        impersonation: { kind: "none" },
      },
    },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 },
    signal: new AbortController().signal,
  }
}

const capabilities = {
  interactiveTransactions: true as const, atomicBatch: false, returningInsert: false, readSessions: false,
  jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100,
  maxBindParams: 100, maxStatementBytes: 100_000,
}
const entity = { name: "record", fields: { id: { type: "string" as const }, status: { type: "string" as const }, secret: { type: "string" as const } } }

function standardProvider(): { provider: InteractiveTransactionProvider; repository: Record<string, ReturnType<typeof vi.fn>> } {
  const repository = {
    insert: vi.fn(async (data: unknown) => data),
    update: vi.fn(async (_id: string, data: unknown) => data),
    delete: vi.fn(async () => undefined),
    findById: vi.fn(), findMany: vi.fn(),
  }
  const provider: InteractiveTransactionProvider = {
    dialect: "test", capabilities, repository: (() => repository) as unknown as PersistenceProvider["repository"],
    runInTransaction: async (work) => work(provider),
  }
  return { provider, repository }
}

type Kind = "create" | "update" | "delete"
const writes: Record<Kind, (repo: ReturnType<PersistenceProvider["repository"]>) => Promise<unknown>> = {
  create: (repo) => (repo as never as { insert(d: unknown): Promise<unknown> }).insert({ id: "1", status: "new" }),
  update: (repo) => (repo as never as { update(i: string, d: unknown): Promise<unknown> }).update("1", { status: "done" }),
  delete: (repo) => (repo as never as { delete(i: string): Promise<void> }).delete("1"),
}

function runStandard(kind: Kind, decision: () => AuthorizationDecision, strict?: boolean) {
  const { provider, repository } = standardProvider()
  const key = `strict-${kind}`
  const execute = vi.fn(async ({ operation }: { operation: { persistence: PersistenceProvider } }) => writes[kind](operation.persistence.repository(entity)))
  const run = () => runOperation({
    operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request(key), ...(strict !== undefined ? { requireMutationPlan: strict } : {}) }),
    definition: {
      key, kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async () => decision() },
      execute: execute as never,
    },
    input: {},
  })
  return { run, execute, repository }
}

const unrestricted = (writableFields: string[] = ["id", "status"]) => createUnrestrictedMutationPlan({ identity, scope, writableFields: new Set(writableFields) })
const restrictedPlan = () => createAuthorizedExecutionPlan({
  identity, scope, action: "x", operationKind: "mutation", readableFields: new Set(["status"]), writableFields: new Set(["status", "id"]),
  obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" },
})

describe("mandatory mutation authority", () => {
  for (const kind of ["create", "update", "delete"] as const) {
    it(`strict mode rejects an allowed ${kind} without a plan and never runs the handler`, async () => {
      const { run, execute } = runStandard(kind, () => ({ allowed: true }), true)
      const error = await run().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ForbiddenError)
      expect((error as Error).message).toContain(`strict-${kind}`)
      expect(execute).not.toHaveBeenCalled()
    })

    it(`strict is the default: an allowed ${kind} without a plan is rejected when requireMutationPlan is unset`, async () => {
      const { run, execute } = runStandard(kind, () => ({ allowed: true }))
      const error = await run().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ForbiddenError)
      expect((error as Error).message).toContain(`strict-${kind}`)
      expect(execute).not.toHaveBeenCalled()
    })

    it(`an explicit requireMutationPlan: false keeps an allowed ${kind} without a plan working`, async () => {
      const { run, execute } = runStandard(kind, () => ({ allowed: true }), false)
      await run()
      expect(execute).toHaveBeenCalledTimes(1)
    })

    it(`the default accepts the unrestricted plan and a restricted plan for ${kind}`, async () => {
      for (const plan of [unrestricted(), restrictedPlan()]) {
        const { run, execute } = runStandard(kind, () => ({ allowed: true, plan }))
        await run()
        expect(execute).toHaveBeenCalledTimes(1)
      }
    })

    it(`strict mode accepts the unrestricted plan for ${kind} and returns the unprojected result`, async () => {
      const { run, execute, repository } = runStandard(kind, () => ({ allowed: true, plan: unrestricted() }), true)
      const result = await run()
      expect(execute).toHaveBeenCalledTimes(1)
      expect(Object.values(repository).some((fn) => fn.mock.calls.length > 0)).toBe(true)
      if (kind !== "delete") expect(Object.keys(result as object).length).toBeGreaterThan(0)
    })
  }

  it("strict mode still denies by decision, and does not affect reads", async () => {
    const { run } = runStandard("create", () => ({ allowed: false, reason: "nope" }), true)
    await expect(run()).rejects.toThrow("nope")
    const result = await runOperation({
      operation: createOperationContext({ persistence: standardProvider().provider, runtimeCapabilities, request: request("strict-read"), requireMutationPlan: true }),
      definition: { key: "strict-read", kind: "read", exposure: "protected", authorization: { authorize: async () => ({ allowed: true }) }, execute: async () => "ok" },
      input: {},
    })
    expect(result).toBe("ok")
  })

  it("strict mode accepts an ordinary restricted mutation plan", async () => {
    const { run, execute } = runStandard("update", () => ({ allowed: true, plan: restrictedPlan() }), true)
    await run()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("enforces writableFields of the unrestricted plan", async () => {
    const { run, execute, repository } = runStandard("update", () => ({ allowed: true, plan: unrestricted(["id"]) }))
    await expect(run()).rejects.toThrow(/field "status"/)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(repository.update).not.toHaveBeenCalled()
    const second = runStandard("create", () => ({ allowed: true, plan: unrestricted([]) }))
    await expect(second.run()).rejects.toBeInstanceOf(ForbiddenError)
    expect(second.repository.insert).not.toHaveBeenCalled()
  })

  it("rejects an unrestricted plan bound to another scope", async () => {
    const other = createUnrestrictedMutationPlan({ identity, scope: { kind: "tenant", tenantId: "tenant-2" }, writableFields: new Set(["status"]) })
    const { run, execute } = runStandard("update", () => ({ allowed: true, plan: other }))
    await expect(run()).rejects.toBeInstanceOf(ForbiddenError)
    expect(execute).not.toHaveBeenCalled()
  })

  it("validates the factory input through the shared plan validation", () => {
    expect(() => createUnrestrictedMutationPlan({ identity, scope, writableFields: new Set([""]) })).toThrow(ConfigurationError)
    expect(() => createUnrestrictedMutationPlan({ identity, scope, writableFields: ["status"] as never })).toThrow(ConfigurationError)
  })

  it("brands and freezes the issued plan only", () => {
    const issued = unrestricted()
    expect(Object.isFrozen(issued)).toBe(true)
    expect(isAuthorizedExecutionPlan(issued)).toBe(true)
    expect(isUnrestrictedMutationPlan(issued)).toBe(true)
    expect(issued.operationKind).toBe("mutation")
    expect(issued.mandatoryResourcePredicate).toBeUndefined()
    expect(issued.obligations).toEqual([])
    expect(issued.dynamicFacts).toEqual([])
    expect(isUnrestrictedMutationPlan(restrictedPlan())).toBe(false)
    expect(isUnrestrictedMutationPlan(undefined)).toBe(false)
    expect(isUnrestrictedMutationPlan(null)).toBe(false)
    expect(isUnrestrictedMutationPlan("plan")).toBe(false)
  })

  describe("forgery attempts are rejected", () => {
    const forgeries: Record<string, () => unknown> = {
      "plain object of the same shape": () => ({ ...unrestricted(), writableFields: new Set(["status"]) }),
      "spread copy": () => ({ ...unrestricted() }),
      "JSON round trip": () => JSON.parse(JSON.stringify(unrestricted())),
      "Object.create(plan)": () => Object.create(unrestricted()),
      "frozen spread copy": () => Object.freeze({ ...unrestricted() }),
      "type cast literal": () => ({ identity, scope, action: "unrestricted-mutation", operationKind: "mutation", readableFields: new Set(), writableFields: new Set(["status"]), obligations: [], dynamicFacts: [], policy: { key: "core.unrestricted-mutation", version: 1, digest: "unrestricted-mutation" } } as unknown as AuthorizationDecision["plan"]),
    }
    for (const [name, make] of Object.entries(forgeries)) {
      it(name, async () => {
        const forged = make()
        expect(isUnrestrictedMutationPlan(forged)).toBe(false)
        expect(isAuthorizedExecutionPlan(forged)).toBe(false)
        for (const strict of [true, false]) {
          const { run, execute } = runStandard("update", () => ({ allowed: true, plan: forged as never }), strict)
          await expect(run()).rejects.toThrow(/framework authorization plan/)
          expect(execute).not.toHaveBeenCalled()
        }
      })
    }

    it("a plan issued by the generic factory is not treated as unrestricted (it still projects results)", async () => {
      const { provider } = standardProvider()
      const result = await runOperation({
        operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("projected") }),
        definition: {
          key: "projected", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" },
          authorization: { authorize: async () => ({ allowed: true, plan: restrictedPlan() }) },
          execute: async () => ({ status: "a", secret: "s" }),
        },
        input: {},
      })
      expect(result).toEqual({ status: "a" })
    })
  })

  describe("atomic-batch pipeline", () => {
    function batchRun(decision: AuthorizationDecision, options: { strict?: boolean; flag?: unknown } = {}) {
      const executeAtomicBatch = vi.fn(async (batch: AtomicBatchPlan<string>): Promise<AtomicBatchResult> => batch.items.map((item) => ({ kind: item.kind, result: item })))
      const atomic: AtomicBatchProvider<string> = {
        dialect: "test", capabilities: { ...capabilities, interactiveTransactions: false as const, atomicBatch: true as const },
        repository: () => { throw new Error("unused") }, executeAtomicBatch,
      }
      const prepare = vi.fn(async () => ({ commands: ["write"], result: { status: "changed" } }))
      const authorize = vi.fn(async () => decision)
      const run = () => runOperation({
        operation: createOperationContext({ persistence: atomic, runtimeCapabilities, request: request("batch"), ...(options.strict !== undefined ? { requireMutationPlan: options.strict } : {}) }),
        definition: {
          key: "batch", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, authorization: { authorize }, prepare,
          ...("flag" in options ? { unconstrainedCommands: options.flag as true } : {}),
        },
        input: {},
      })
      return { run, prepare, authorize, executeAtomicBatch }
    }

    it("the default refuses an atomic-batch mutation without unconstrainedCommands, naming the flag, before authorizing or preparing", async () => {
      for (const decision of [{ allowed: true }, { allowed: true, plan: unrestricted() }] as AuthorizationDecision[]) {
        for (const strict of [undefined, true]) {
          const { run, prepare, authorize, executeAtomicBatch } = batchRun(decision, strict === undefined ? {} : { strict })
          const error = await run().catch((e: unknown) => e)
          expect(error).toBeInstanceOf(ConfigurationError)
          expect((error as Error).message).toContain("unconstrainedCommands")
          expect((error as Error).message).toContain("batch")
          expect(authorize).not.toHaveBeenCalled()
          expect(prepare).not.toHaveBeenCalled()
          expect(executeAtomicBatch).not.toHaveBeenCalled()
        }
      }
    })

    it("the default runs an atomic-batch mutation that declares unconstrainedCommands and is allowed without a plan", async () => {
      const { run, authorize, executeAtomicBatch } = batchRun({ allowed: true }, { flag: true })
      await expect(run()).resolves.toEqual({ status: "changed" })
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(executeAtomicBatch).toHaveBeenCalledTimes(1)
    })

    it("rejects any mutation plan for an atomic batch, with or without the flag and in either mode", async () => {
      for (const plan of [unrestricted(), restrictedPlan()]) {
        for (const options of [{ flag: true }, { flag: true, strict: false }, { strict: false }]) {
          const bad = batchRun({ allowed: true, plan }, options)
          const error = await bad.run().catch((e: unknown) => e)
          expect(error).toBeInstanceOf(ConfigurationError)
          expect((error as Error).message).toMatch(/adapter-bound command plan/)
          expect(bad.prepare).not.toHaveBeenCalled()
          expect(bad.executeAtomicBatch).not.toHaveBeenCalled()
        }
      }
    })

    it("requireMutationPlan: false does not need the flag", async () => {
      const { run, executeAtomicBatch } = batchRun({ allowed: true }, { strict: false })
      await expect(run()).resolves.toEqual({ status: "changed" })
      expect(executeAtomicBatch).toHaveBeenCalledTimes(1)
    })

    it("still denies by decision even with the flag", async () => {
      const { run, prepare } = batchRun({ allowed: false, reason: "nope" }, { flag: true })
      await expect(run()).rejects.toThrow("nope")
      expect(prepare).not.toHaveBeenCalled()
    })

    it("the standard-mutation atomic-batch fallback follows the same gate through its own unconstrainedCommands", async () => {
      const executeAtomicBatch = vi.fn(async (batch: AtomicBatchPlan<string>): Promise<AtomicBatchResult> => batch.items.map((item) => ({ kind: item.kind, result: item })))
      const atomic: AtomicBatchProvider<string> = {
        dialect: "test", capabilities: { ...capabilities, interactiveTransactions: false as const, atomicBatch: true as const },
        repository: () => { throw new Error("unused") }, executeAtomicBatch,
      }
      const definition = (fallback: Record<string, unknown>) => ({
        key: "fallback", kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, atomicity: { kind: "standard" as const, mode: "required" as const },
        authorization: { authorize: async () => ({ allowed: true as const }) },
        execute: async () => "unused",
        atomicBatch: { prepare: async () => ({ commands: ["write"], result: "done" }), ...fallback },
      })
      const run = (fallback: Record<string, unknown>) => runOperation({
        operation: createOperationContext({ persistence: atomic, runtimeCapabilities, request: request("fallback") }),
        definition: definition(fallback) as never,
        input: {},
      })
      await expect(run({})).rejects.toThrow(/unconstrainedCommands/)
      expect(executeAtomicBatch).not.toHaveBeenCalled()
      await expect(run({ unconstrainedCommands: true })).resolves.toBe("done")
      expect(executeAtomicBatch).toHaveBeenCalledTimes(1)
      await expect(run({ unconstrainedCommands: "true" })).rejects.toBeInstanceOf(ConfigurationError)
    })
  })

  it("nested operations inherit strict mode, whether it was explicit or the default", async () => {
    const { provider } = standardProvider()
    for (const strict of [undefined, true]) {
      const child = vi.fn(async () => "child")
      const childDef = { key: "child", kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, atomicity: { kind: "standard" as const, mode: "required" as const }, authorization: { authorize: async () => ({ allowed: true }) }, execute: child }
      await expect(runOperation({
        operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("parent"), ...(strict !== undefined ? { requireMutationPlan: strict } : {}) }),
        definition: {
          key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" },
          authorization: { authorize: async () => ({ allowed: true, plan: unrestricted() }) },
          execute: async ({ operation }: { operation: { invoke(d: never, i: unknown): Promise<unknown> } }) => operation.invoke(childDef as never, {}),
        },
        input: {},
      })).rejects.toBeInstanceOf(ForbiddenError)
      expect(child).not.toHaveBeenCalled()
    }
  })

  it("nested operations inherit an explicit opt-out", async () => {
    const { provider } = standardProvider()
    const child = vi.fn(async () => "child")
    const childDef = { key: "child", kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, atomicity: { kind: "standard" as const, mode: "required" as const }, authorization: { authorize: async () => ({ allowed: true }) }, execute: child }
    await expect(runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("parent"), requireMutationPlan: false }),
      definition: {
        key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" },
        authorization: { authorize: async () => ({ allowed: true, plan: unrestricted() }) },
        execute: async ({ operation }: { operation: { invoke(d: never, i: unknown): Promise<unknown> } }) => operation.invoke(childDef as never, {}),
      },
      input: {},
    })).resolves.toBe("child")
    expect(child).toHaveBeenCalledTimes(1)
  })

  it("resolves requireMutationPlan to a concrete boolean on the run context", () => {
    const { provider } = standardProvider()
    const resolve = (value?: boolean) => createOperationRunContext(createOperationContext({ persistence: provider, runtimeCapabilities, ...(value !== undefined ? { requireMutationPlan: value } : {}) })).requireMutationPlan
    expect(resolve()).toBe(true)
    expect(resolve(true)).toBe(true)
    expect(resolve(false)).toBe(false)
  })
})
