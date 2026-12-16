import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ForbiddenError, ValidationError, ConflictError, TimeoutError, encodeExecutionScopeId, type Principal, type RequestContext } from "../../domain"
import { Predicate, type PredicateNode } from "../../domain/predicate"
import type { AtomicBatchProvider, AtomicBatchResult } from "../../persistence"
import {
  auditCommand, deleteCommand, insertCommand, updateCommand, cacheGenerationCommand, type AtomicBatchCommand, type SemanticAtomicBatchProvider,
} from "../../persistence"
import type { RuntimeCapabilities } from "../../bootstrap/runtimeCapabilities"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan } from "../../security"
import { createOperationContext } from "../operationContext"
import { createExecutionDeadline } from "../deadline"
import { runOperation } from "../operationPipeline"
import { validateOperationDefinition } from "../validateOperationDefinition"
import type { AuthorizationDecision } from "../operationDefinition"
import { registerTenantScopedProvider } from "../../persistence/tenantScopeBrand"
import { createSemanticTestProvider } from "./semanticBatchTestProvider"

const runtimeCapabilities: RuntimeCapabilities = { deferredExecution: false, cache: false }
const principal: Principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const otherScope = { kind: "tenant", tenantId: "tenant-2" } as const
const identity = { actor: principal, subject: principal }

function request(operationKey: string): RequestContext {
  return {
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId: encodeExecutionScopeId(scope),
    authority: {
      identity, correlationId: "correlation-1",
      grant: {
        grantId: "grant-1", source: { kind: "route", routeKey: operationKey }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, purpose: "test", reason: "test",
        issuedAt: "2026-09-10T00:00:00.000Z",
        policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" },
        delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 }, signal: new AbortController().signal,
  }
}

const entity = { name: "tasks", primaryKey: "id", versionField: "version", fields: ["id", "title", "status", "ownerId", "version"] }
const policy = { key: "p", version: 1, digest: "d" }
const plan = (args: { mandatory?: PredicateNode; writable?: string[]; dynamicFacts?: never[]; scope?: typeof scope | typeof otherScope } = {}) => createAuthorizedExecutionPlan({
  identity, scope: args.scope ?? scope, action: "tasks.write", operationKind: "mutation", readableFields: new Set(["id", "title", "ok"]),
  writableFields: new Set(args.writable ?? ["id", "title", "status", "ownerId"]), obligations: [], dynamicFacts: [], policy,
  ...(args.mandatory ? { mandatoryResourcePredicate: args.mandatory } : {}),
})
const unrestricted = (writable = ["id", "title", "status", "ownerId"]) => createUnrestrictedMutationPlan({ identity, scope, writableFields: new Set(writable) })
const seedRows = () => ({ tasks: [{ id: "1", title: "t1", status: "open", ownerId: "u1", version: 1 }, { id: "2", title: "t2", status: "open", ownerId: "u2", version: 1 }] })

function setup(args: {
  decision: AuthorizationDecision
  commands: (input: unknown) => AtomicBatchCommand[]
  provider?: SemanticAtomicBatchProvider
  strict?: boolean
  extra?: Record<string, unknown>
  verify?: (a: { commandResults: readonly unknown[] }) => void
}) {
  const provider = args.provider ?? createSemanticTestProvider(seedRows())
  const authorize = vi.fn(async () => args.decision)
  const prepare = vi.fn(async ({ input }: { input: unknown }) => ({ commands: args.commands(input), result: { ok: true }, ...(args.verify ? { verify: args.verify } : {}) }))
  const run = (input: unknown = {}) => runOperation({
    operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic"), ...(args.strict !== undefined ? { requireMutationPlan: args.strict } : {}) }),
    definition: { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize }, prepare, ...args.extra } as never,
    input,
  })
  return { run, provider: provider as ReturnType<typeof createSemanticTestProvider>, authorize, prepare }
}

const lastReceived = (provider: ReturnType<typeof createSemanticTestProvider>) => provider.received[provider.received.length - 1]!
/** The conjuncts of nested ANDs: what the database must all satisfy. */
const conjuncts = (node: PredicateNode | undefined): PredicateNode[] => node === undefined ? [] : node.kind === "and" ? node.filters.flatMap(conjuncts) : [node]
const conditionOf = (command: AtomicBatchCommand | undefined) => (command as { condition?: PredicateNode } | undefined)?.condition

describe("semantic atomic batch: plan enforcement", () => {
  it("accepts a restricted plan and passes insert, update and delete through the provider", async () => {
    const t = setup({
      decision: { allowed: true, plan: plan({ mandatory: Predicate.eq("ownerId", "u1") }) },
      commands: () => [
        insertCommand({ entity, values: { id: "3", title: "t3", ownerId: "u1" } }),
        updateCommand({ entity, id: "1", values: { title: "new" } }),
        deleteCommand({ entity, id: "1" }),
      ],
    })
    await expect(t.run()).resolves.toEqual({ ok: true })
    expect(t.provider.tables.tasks!.map((row) => row.id)).toEqual(["2", "3"])
  })

  it("refuses an insert outside the required predicate and applies nothing", async () => {
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: Predicate.eq("ownerId", "u1") }) }, commands: () => [insertCommand({ entity, values: { id: "3", ownerId: "u2" } })] })
    await expect(t.run()).rejects.toBeInstanceOf(ForbiddenError)
    expect(t.provider.received).toEqual([])
  })

  it("refuses an insert that omits a field the required predicate needs", async () => {
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: Predicate.eq("ownerId", "u1") }) }, commands: () => [insertCommand({ entity, values: { id: "3" } })] })
    await expect(t.run()).rejects.toBeInstanceOf(ForbiddenError)
  })

  it("refuses a non-writable field on insert and update", async () => {
    for (const command of [insertCommand({ entity, values: { id: "3", version: 5 } }), updateCommand({ entity, id: "1", values: { ownerId: "u1", status: "x" } })]) {
      const t = setup({ decision: { allowed: true, plan: plan({ writable: ["id", "title"] }) }, commands: () => [command] })
      await expect(t.run()).rejects.toThrow(/does not permit writes to field/)
      expect(t.provider.received).toEqual([])
    }
  })

  it("adds the required predicate to an update condition, after the caller's condition", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const own = Predicate.eq("status", "open")
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: required, writable: ["title"] }) }, commands: () => [updateCommand({ entity, id: "1", values: { title: "x" }, condition: own })] })
    await t.run()
    // The caller's condition and the plan predicate are both required (the post-image residual may repeat the latter).
    expect(conjuncts(conditionOf(lastReceived(t.provider)[0]))).toEqual(expect.arrayContaining([own, required]))
    expect(lastReceived(t.provider)[0]).toMatchObject({ condition: { kind: "and" } })
  })

  it("adds the required predicate to a delete with no caller condition", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: required }) }, commands: () => [deleteCommand({ entity, id: "1" })] })
    await t.run()
    expect(conditionOf(lastReceived(t.provider)[0])).toEqual(required)
  })

  it("a caller condition that ORs around the plan predicate stays conjoined with it", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const escape = Predicate.or(Predicate.eq("ownerId", "u2"), Predicate.literal(true))
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: required }) }, commands: () => [updateCommand({ entity, id: "2", values: { title: "x" }, condition: escape }), ] })
    await expect(t.run()).rejects.toBeInstanceOf(ConflictError)
    expect(conjuncts(conditionOf(lastReceived(t.provider)[0]))).toEqual(expect.arrayContaining([escape, required]))
    expect(t.provider.tables.tasks![1]!.title).toBe("t2")
    const d = setup({ decision: { allowed: true, plan: plan({ mandatory: required }) }, commands: () => [deleteCommand({ entity, id: "2", condition: escape })] })
    await expect(d.run()).rejects.toBeInstanceOf(ConflictError)
    expect(conditionOf(lastReceived(d.provider)[0])).toEqual(Predicate.and(escape, required))
    expect(d.provider.tables.tasks).toHaveLength(2)
  })

  it("the post-image of an update must still satisfy the mandatory predicate", async () => {
    const mandatory = Predicate.eq("ownerId", "u1")
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory }) }, commands: () => [updateCommand({ entity, id: "1", values: { ownerId: "u2" } })] })
    await expect(t.run()).rejects.toBeInstanceOf(ForbiddenError)
    const ok = setup({ decision: { allowed: true, plan: plan({ mandatory }) }, commands: () => [updateCommand({ entity, id: "1", values: { ownerId: "u1", title: "x" } })] })
    await ok.run()
    // The written ownerId satisfies the predicate, so the post-image rewrite decides it and adds nothing beyond the pre-image requirement.
    expect(conditionOf(lastReceived(ok.provider)[0])).toEqual(mandatory)
  })

  it("an unrestricted plan enforces only writableFields and adds no condition", async () => {
    const t = setup({
      decision: { allowed: true, plan: unrestricted(["title", "id", "ownerId"]) },
      commands: () => [insertCommand({ entity, values: { id: "9", ownerId: "anyone" } }), updateCommand({ entity, id: "2", values: { title: "x" } }), deleteCommand({ entity, id: "1" })],
    })
    await t.run()
    expect(lastReceived(t.provider).map(conditionOf)).toEqual([undefined, undefined, undefined])
    const bad = setup({ decision: { allowed: true, plan: unrestricted(["title"]) }, commands: () => [updateCommand({ entity, id: "2", values: { status: "x" } })] })
    await expect(bad.run()).rejects.toBeInstanceOf(ForbiddenError)
  })

  it("audit, outbox-style and cache commands pass through a restricted plan unchanged", async () => {
    const tag = cacheGenerationCommand("tag")
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: Predicate.eq("ownerId", "u1") }) }, commands: () => [tag] })
    await t.run()
    expect(lastReceived(t.provider)[0]).toEqual(tag)
  })

  it("refuses a plan whose scope or identity does not match the operation, before prepare", async () => {
    const t = setup({ decision: { allowed: true, plan: plan({ scope: otherScope }) }, commands: () => [deleteCommand({ entity, id: "1" })] })
    await expect(t.run()).rejects.toThrow(/identity or scope does not match/)
    expect(t.prepare).not.toHaveBeenCalled()
    const other: Principal = { ...principal, id: "someone-else" }
    const forged = createAuthorizedExecutionPlan({ identity: { actor: other, subject: other }, scope, action: "x", operationKind: "mutation", readableFields: new Set(), writableFields: new Set(["title"]), obligations: [], dynamicFacts: [], policy })
    const u = setup({ decision: { allowed: true, plan: forged }, commands: () => [] })
    await expect(u.run()).rejects.toBeInstanceOf(ForbiddenError)
  })

  it("strict mode (the default) still requires a plan; requireMutationPlan: false lets a planless batch through unconstrained", async () => {
    for (const strict of [undefined, true]) {
      const t = setup({ decision: { allowed: true }, commands: () => [deleteCommand({ entity, id: "1" })], ...(strict !== undefined ? { strict } : {}) })
      await expect(t.run()).rejects.toBeInstanceOf(ForbiddenError)
      expect(t.prepare).not.toHaveBeenCalled()
    }
    const lenient = setup({ decision: { allowed: true }, commands: () => [deleteCommand({ entity, id: "1" })], strict: false })
    await lenient.run()
    expect(conditionOf(lastReceived(lenient.provider)[0])).toBeUndefined()
  })

  it("denial still denies", async () => {
    const t = setup({ decision: { allowed: false, reason: "nope" }, commands: () => [] })
    await expect(t.run()).rejects.toThrow("nope")
    expect(t.prepare).not.toHaveBeenCalled()
  })
})

describe("semantic atomic batch: configuration", () => {
  const base = { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, authorization: { authorize: async () => ({ allowed: true }) }, prepare: async () => ({ commands: [], result: 1 }) }

  it("semantic plus unconstrainedCommands is refused at definition time, naming the removal", () => {
    expect(() => validateOperationDefinition({ ...base, commands: "semantic", unconstrainedCommands: true } as never)).toThrow(ConfigurationError)
    expect(() => validateOperationDefinition({ ...base, commands: "semantic", unconstrainedCommands: true } as never)).toThrow(/removed in 0\.6\.0/)
    expect(() => validateOperationDefinition({ ...base, commands: "semantic", unconstrainedCommands: undefined } as never)).toThrow(ConfigurationError)
  })

  it("a definition that still declares unconstrainedCommands is refused at run time as well, before authorize", async () => {
    const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [], extra: { unconstrainedCommands: true } })
    await expect(t.run()).rejects.toThrow(/removed in 0\.6\.0/)
    expect(t.authorize).not.toHaveBeenCalled()
  })

  it("accepts commands: semantic on an atomic-batch mutation", () => {
    expect(() => validateOperationDefinition({ ...base, commands: "semantic" } as never)).not.toThrow()
    expect(() => validateOperationDefinition(base as never)).not.toThrow()
  })

  it.each(["opaque", true, undefined, null, 1])("refuses commands: %s", (value) => {
    expect(() => validateOperationDefinition({ ...base, commands: value } as never)).toThrow(/commands must be "semantic"/)
  })

  it("refuses commands: semantic outside an atomic-batch mutation", () => {
    expect(() => validateOperationDefinition({ key: "r", kind: "read", exposure: "internal", commands: "semantic", execute: async () => 1 } as never)).toThrow(/only allowed on atomic-batch mutation/)
    expect(() => validateOperationDefinition({ key: "m", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, commands: "semantic", authorization: { authorize: async () => ({ allowed: true }) }, execute: async () => 1 } as never)).toThrow(/only allowed on atomic-batch mutation/)
  })

  it("a provider without the capability is a ConfigurationError before authorize", async () => {
    const opaque: AtomicBatchProvider<unknown> = {
      dialect: "t", capabilities: { interactiveTransactions: false, atomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false },
      repository: () => { throw new Error("unused") }, executeAtomicBatch: async (): Promise<AtomicBatchResult> => [],
    }
    for (const provider of [opaque as never, { ...createSemanticTestProvider(), capabilities: { ...createSemanticTestProvider().capabilities, semanticAtomicBatch: false } } as never, { ...createSemanticTestProvider(), executeSemanticAtomicBatch: undefined } as never]) {
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [], provider })
      await expect(t.run()).rejects.toThrow(/semanticAtomicBatch capability/)
      expect(t.authorize).not.toHaveBeenCalled()
      expect(t.prepare).not.toHaveBeenCalled()
    }
  })

  it("a semantic provider without the opaque capability still runs", async () => {
    const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })] })
    expect(t.provider.capabilities.atomicBatch).toBe(false)
    await expect(t.run()).resolves.toEqual({ ok: true })
  })

  it("an opaque batch is refused under strict authority, naming commands: semantic, and unchanged with requireMutationPlan: false", async () => {
    const executeAtomicBatch = vi.fn(async (batch: { items: readonly { kind: string }[] }): Promise<AtomicBatchResult> => batch.items.map((item) => ({ kind: item.kind, result: 1 }) as never))
    const provider: AtomicBatchProvider<string> = { dialect: "t", capabilities: { interactiveTransactions: false, atomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }, repository: () => { throw new Error("unused") }, executeAtomicBatch: executeAtomicBatch as never }
    const authorize = vi.fn(async (): Promise<AuthorizationDecision> => ({ allowed: true }))
    const prepare = vi.fn(async () => ({ commands: ["w"], result: 1 }))
    const run = (strict?: boolean) => runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("opaque"), ...(strict !== undefined ? { requireMutationPlan: strict } : {}) }),
      definition: { key: "opaque", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, authorization: { authorize }, prepare } as never,
      input: {},
    })
    for (const strict of [undefined, true]) {
      const error = await run(strict).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toContain('commands: "semantic"')
      expect((error as Error).message).toContain("opaque")
    }
    expect(authorize).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(executeAtomicBatch).not.toHaveBeenCalled()
    await expect(run(false)).resolves.toBe(1)
    expect(executeAtomicBatch).toHaveBeenCalledTimes(1)
  })
})

describe("semantic atomic batch: atomicity and adversarial commands", () => {
  it("a conditional failure rolls back every command, including audit", async () => {
    const t = setup({
      decision: { allowed: true, plan: plan({ mandatory: Predicate.eq("ownerId", "u1") }) },
      commands: () => [insertCommand({ entity, values: { id: "3", ownerId: "u1" } }), updateCommand({ entity, id: "1", values: { title: "x" } }), updateCommand({ entity, id: "2", values: { title: "y" } })],
    })
    await expect(t.run()).rejects.toBeInstanceOf(ConflictError)
    expect(t.provider.tables).toEqual(seedRows())
  })

  it("a version mismatch fails the batch and leaves the rows untouched", async () => {
    const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [updateCommand({ entity, id: "1", values: { title: "x" } }), deleteCommand({ entity, id: "2", expectedVersion: 99 })] })
    await expect(t.run()).rejects.toBeInstanceOf(ConflictError)
    expect(t.provider.tables).toEqual(seedRows())
  })

  it("hand-built commands that skip the constructor are re-validated and refused, never reaching the provider", async () => {
    const forged: unknown[] = [
      { version: 1, kind: "delete", entity, id: "1", where: "1=1" },
      { version: 1, kind: "update", entity: { name: "tasks", fields: ["id", "title"] }, id: "1", values: { secret: "x" } },
      { kind: "delete", entity, id: "1" },
      "DELETE FROM tasks",
      { version: 1, kind: "command", command: "raw" },
    ]
    for (const command of forged) {
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [command as never] })
      await expect(t.run()).rejects.toBeInstanceOf(ValidationError)
      expect(t.provider.received).toEqual([])
    }
  })

  it("a hand-built but well-formed command is accepted and constrained like a constructed one", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const handBuilt = { version: 1, kind: "delete", entity: { name: "tasks", primaryKey: "id", fields: ["id", "ownerId"] }, id: "1" }
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: required }) }, commands: () => [handBuilt as never] })
    await t.run()
    expect(conditionOf(lastReceived(t.provider)[0])).toEqual(required)
    expect(t.provider.tables.tasks).toHaveLength(1)
  })

  it("a command mutated after construction cannot widen the write: the pipeline snapshots what it validated", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const command = { version: 1, kind: "update", entity, id: "1", values: { title: "ok" } } as { values: Record<string, unknown> }
    const t = setup({ decision: { allowed: true, plan: plan({ mandatory: required, writable: ["title"] }) }, commands: () => [command as never] })
    const sent = vi.spyOn(t.provider, "executeSemanticAtomicBatch")
    await t.run()
    const received = sent.mock.calls[0]![0][0]!
    command.values.status = "tampered"
    expect(received).not.toBe(command)
    expect((received as { values: Record<string, unknown> }).values).toEqual({ title: "ok" })
    expect(Object.isFrozen(received)).toBe(true)
    expect(Object.isFrozen(sent.mock.calls[0]![0])).toBe(true)
  })

  it("a prototype-polluted command and an accessor-backed command are refused", async () => {
    const polluted = Object.create({ kind: "delete", version: 1, entity, id: "1" })
    const accessor = { version: 1, kind: "delete", entity }
    Object.defineProperty(accessor, "id", { enumerable: true, get: () => "1" })
    for (const command of [polluted, accessor]) {
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [command] })
      await expect(t.run()).rejects.toBeInstanceOf(ValidationError)
      expect(t.provider.received).toEqual([])
    }
  })

  it("commands added with addCommand are validated and constrained like prepared ones", async () => {
    const required = Predicate.eq("ownerId", "u1")
    const provider = createSemanticTestProvider(seedRows())
    await runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic") }),
      definition: {
        key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic",
        authorization: { authorize: async () => ({ allowed: true, plan: plan({ mandatory: required }) }) },
        prepare: async ({ operation }: { operation: { addCommand(c: AtomicBatchCommand): void } }) => { operation.addCommand(deleteCommand({ entity, id: "1" })); return { commands: [], result: 1 } },
      } as never,
      input: {},
    })
    expect(conditionOf(provider.received[0]![0])).toEqual(required)
  })

  it("passes provider results to verify (prepared commands only) and rejects malformed provider results as committed", async () => {
    const verify = vi.fn()
    const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })], verify })
    await t.run()
    expect(verify).toHaveBeenCalledWith({ result: { ok: true }, commandResults: [{ affectedRows: 1 }] })

    const badResults: unknown[] = [[], [{ kind: "insert", result: 1 }], [null], [{ kind: "delete" }], "nope"]
    for (const results of badResults) {
      const provider = { ...createSemanticTestProvider(seedRows()), executeSemanticAtomicBatch: async () => results } as never
      const u = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })], provider })
      await expect(u.run()).rejects.toMatchObject({ committed: true, name: "OperationCommittedEffectError" })
    }
  })

  it("converts the definition audit and outbox into commands after the prepared ones", async () => {
    const t = setup({
      decision: { allowed: true, plan: unrestricted() },
      commands: () => [deleteCommand({ entity, id: "1" })],
      extra: { audit: { action: "tasks.delete", resourceType: "tasks", resolveResourceId: () => "1" } },
    })
    await t.run()
    expect(lastReceived(t.provider).map((command) => command.kind)).toEqual(["delete", "audit"])
    expect(lastReceived(t.provider)[1]).toMatchObject({ kind: "audit", record: { action: "tasks.delete", resourceId: "1" } })
  })

  it("a prepared audit command is also accepted", async () => {
    const t = setup({
      decision: { allowed: true, plan: unrestricted() },
      commands: () => [auditCommand({ id: "a", occurredAt: new Date(), action: "x", resourceType: "t", resourceId: "1", actor: principal, tenantId: null, oldValue: null, newValue: null })],
    })
    await t.run()
    expect(lastReceived(t.provider)[0]!.kind).toBe("audit")
  })
})

describe("semantic atomic batch: markers, outbox and results", () => {
  const withMarkers = (markers: unknown[], provider = createSemanticTestProvider(seedRows())) => ({
    provider,
    run: (extra: Record<string, unknown> = {}) => runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic"), commitMarkers: markers as never }),
      definition: {
        key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic",
        authorization: { authorize: async () => ({ allowed: true, plan: unrestricted() }) },
        prepare: async () => ({ commands: [deleteCommand({ entity, id: "1" })], result: { ok: true }, verify: (a: { commandResults: readonly unknown[] }) => { verified.push([...a.commandResults]) } }),
        ...extra,
      } as never,
      input: {},
    }),
  })
  const verified: unknown[][] = []

  it("turns idempotency and cache-generation commit markers into commands after the prepared ones, in order", async () => {
    verified.length = 0
    const fence = vi.fn(async () => undefined)
    const commit = { scope: "s", key: "k", fingerprint: "f", token: "t" }
    const t = withMarkers([
      { name: "idem", fence, batchItem: () => ({ kind: "idempotency", commit }) },
      { name: "tag", batchItem: async () => ({ kind: "cache-generation", tag: "tasks" }) },
      { name: "fence-only", fence },
    ])
    await t.run()
    expect(fence).toHaveBeenCalledTimes(2)
    expect(lastReceived(t.provider).map((command) => command.kind)).toEqual(["delete", "idempotencyCommit", "cacheGeneration"])
    expect(lastReceived(t.provider)[1]).toMatchObject({ commit })
    expect(lastReceived(t.provider)[2]).toMatchObject({ tag: "tasks" })
    // verify sees only what prepare produced, not the appended commands.
    expect(verified).toEqual([[{ affectedRows: 1 }]])
  })

  it("refuses an opaque marker item for a semantic batch before the provider runs", async () => {
    const t = withMarkers([{ name: "x", batchItem: () => ({ kind: "command", command: "raw" }) }])
    await expect(t.run()).rejects.toThrow('Semantic atomic-batch operation semantic refused: it carries an opaque command commit marker that no authorization plan can constrain. Fix: stage it with the semantic command for command.')
    expect(t.provider.received).toEqual([])
    const audit = withMarkers([{ name: "y", batchItem: () => ({ kind: "audit", record: {} }) }])
    await expect(audit.run()).rejects.toThrow(/opaque audit commit marker/)
  })

  it("adds the operation's outbox records as outbox commands with generated ids and times", async () => {
    const provider = createSemanticTestProvider(seedRows())
    await runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic") }),
      definition: {
        key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic",
        authorization: { authorize: async () => ({ allowed: true, plan: unrestricted() }) },
        prepare: async ({ operation }: { operation: { addOutboxRecord(record: unknown): void } }) => {
          operation.addOutboxRecord({ kind: "internal", type: "task.deleted", version: 1, scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "task", aggregateId: "1", payload: {}, idempotencyKey: "k1" })
          return { commands: [deleteCommand({ entity, id: "1" })], result: 1 }
        },
      } as never,
      input: {},
    })
    const commands = lastReceived(provider)
    expect(commands.map((command) => command.kind)).toEqual(["delete", "outbox"])
    const record = (commands[1] as { record: { id: string; occurredAt: unknown; type: string } }).record
    expect(record.type).toBe("task.deleted")
    expect(record.id).toEqual(expect.any(String))
    expect(record.id.length).toBeGreaterThan(0)
    expect(record.occurredAt).toBeInstanceOf(Date)
  })

  it("reports malformed provider results as committed, naming what was wrong", async () => {
    const cases: [unknown, RegExp][] = [
      [[], /Expected 1 results for 1 atomic batch commands\./],
      ["nope", /Expected 1 results for 1 atomic batch commands\./],
      [[{ kind: "insert", result: 1 }], /index 0 does not match the submitted delete command\./],
      [[null], /index 0 does not match the submitted delete command\./],
      [[{ kind: "delete" }], /index 0 does not match the submitted delete command\./],
      [[{ kind: "delete", result: 1 }, { kind: "delete", result: 1 }], /Expected 1 results/],
    ]
    for (const [results, pattern] of cases) {
      const provider = { ...createSemanticTestProvider(seedRows()), executeSemanticAtomicBatch: async () => results } as never
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })], provider })
      const error = await t.run().catch((e: unknown) => e) as { committed: boolean; message: string; cause: Error; failures: unknown[] }
      expect(error.committed).toBe(true)
      expect(error.message).toBe("Operation semantic committed, but the persistence provider returned incomplete or malformed batch results.")
      expect(error.cause.message).toMatch(pattern)
      expect(error.failures).toEqual([error.cause])
    }
  })

  it("accepts a provider result that carries an own result property of any value", async () => {
    const provider = { ...createSemanticTestProvider(seedRows()), executeSemanticAtomicBatch: async () => [{ kind: "delete", result: undefined }] } as never
    const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })], provider })
    await expect(t.run()).resolves.toEqual({ ok: true })
  })

  describe("tenant-scoped semantic providers", () => {
    const scoped = (tenantId: string) => {
      const provider = { ...createSemanticTestProvider(seedRows()), tenantId, scope: { kind: "tenant", tenantId } } as never
      registerTenantScopedProvider(provider)
      return provider as ReturnType<typeof createSemanticTestProvider>
    }

    it("runs when the provider's tenant is the operation's tenant", async () => {
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [deleteCommand({ entity, id: "1" })], provider: scoped("tenant-1") })
      await expect(t.run()).resolves.toEqual({ ok: true })
    })

    it("is a ConfigurationError for another tenant, before authorization", async () => {
      const t = setup({ decision: { allowed: true, plan: unrestricted() }, commands: () => [], provider: scoped("tenant-2") })
      await expect(t.run()).rejects.toThrow('Operation semantic refused: its tenant does not match the persistence provider, so rows of another tenant could be written. Fix: run the operation with persistence scoped to the request tenant.')
      expect(t.authorize).not.toHaveBeenCalled()
    })
  })

  describe("maxBatchItems", () => {
    const limited = (maxBatchItems: number) => {
      const base = createSemanticTestProvider(seedRows())
      return { ...base, capabilities: { ...base.capabilities, maxBatchItems } } as ReturnType<typeof createSemanticTestProvider>
    }
    const run = (provider: ReturnType<typeof createSemanticTestProvider>, extra: Record<string, unknown> = {}) => setup({
      decision: { allowed: true, plan: unrestricted() }, provider, extra,
      commands: () => [deleteCommand({ entity, id: "1" }), updateCommand({ entity, id: "2", values: { title: "x" } })],
    })
    const audit = { audit: { action: "tasks.write", resourceType: "tasks", resolveResourceId: () => "1" } }

    it("runs at exactly the limit and is refused one over, without calling the provider", async () => {
      const ok = run(limited(2))
      await expect(ok.run()).resolves.toEqual({ ok: true })
      const over = run(limited(1))
      const spy = vi.spyOn(over.provider, "executeSemanticAtomicBatch")
      const error = await over.run().catch((e: unknown) => e) as ConfigurationError
      expect(error).toBeInstanceOf(ConfigurationError)
      expect(error.message).toBe("Atomic batch refused: it holds 2 commands and the limit is 1. Fix: split the work into smaller batches, or raise maxBatchItems.")
      expect(error.details).toEqual({ limit: "maxBatchItems", actual: 2, maximum: 1 })
      expect(spy).not.toHaveBeenCalled()
    })

    it("counts the audit command in the final total", async () => {
      await expect(run(limited(3), audit).run()).resolves.toEqual({ ok: true })
      const over = run(limited(2), audit)
      await expect(over.run()).rejects.toThrow('Atomic batch refused: it holds 3 commands and the limit is 2. Fix: split the work into smaller batches, or raise maxBatchItems.')
      expect(over.provider.received).toEqual([])
    })

    it("counts commit markers in the final total", async () => {
      const markers = [{ name: "tag", batchItem: () => ({ kind: "cache-generation", tag: "t" }) }]
      const exec = (max: number) => {
        const provider = limited(max)
        return runOperation({
          operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic"), commitMarkers: markers as never }),
          definition: { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize: async () => ({ allowed: true, plan: unrestricted() }) }, prepare: async () => ({ commands: [deleteCommand({ entity, id: "1" })], result: 1 }) } as never,
          input: {},
        })
      }
      await expect(exec(2)).resolves.toBe(1)
      await expect(exec(1)).rejects.toThrow('Atomic batch refused: it holds 2 commands and the limit is 1. Fix: split the work into smaller batches, or raise maxBatchItems.')
    })
  })
})

describe("semantic atomic batch: io", () => {
  it("hands the batch call the run's own signal and deadline, by identity", async () => {
    const provider = createSemanticTestProvider(seedRows())
    const spy = vi.spyOn(provider, "executeSemanticAtomicBatch")
    const controller = new AbortController()
    const deadline = createExecutionDeadline(new Date("2031-01-01T00:00:00.000Z"))
    const operation = createOperationContext({ persistence: provider, runtimeCapabilities, request: { ...request("semantic"), signal: controller.signal }, deadline })
    await runOperation({
      operation,
      definition: { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize: vi.fn(async () => ({ allowed: true as const, plan: unrestricted() })) }, prepare: () => ({ commands: [updateCommand({ entity, id: "1", values: { title: "x" } })], result: { ok: true } }) } as never,
      input: {},
    })
    const io = spy.mock.calls[0]![1] as { signal?: AbortSignal; deadline?: { expiresAt: Date } }
    // The batch carries the run's signal: aborting the request aborts it, and the deadline is the run's.
    expect(io.signal).toBeInstanceOf(AbortSignal)
    controller.abort()
    expect(io.signal!.aborted).toBe(true)
    expect(io.deadline!.expiresAt.getTime()).toBe(deadline.expiresAt.getTime())
  })

  it("makes no batch call when the deadline passes after the last check before the batch", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z")
    const provider = createSemanticTestProvider(seedRows())
    const spy = vi.spyOn(provider, "executeSemanticAtomicBatch")
    await expect(runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic"), clock: { now: () => new Date(now) }, commitMarkers: [{ name: "late", fence: async () => { now += 365 * 24 * 60 * 60 * 1000 } }] } as never),
      definition: { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize: vi.fn(async () => ({ allowed: true as const, plan: unrestricted() })) }, prepare: () => ({ commands: [updateCommand({ entity, id: "1", values: { title: "x" } })], result: { ok: true } }) } as never,
      input: {},
    })).rejects.toBeInstanceOf(TimeoutError)
    expect(spy).not.toHaveBeenCalled()
  })

  it("makes no batch call when the deadline passes while the batch is being prepared", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z")
    const clock = { now: () => new Date(now) }
    const provider = createSemanticTestProvider(seedRows())
    const spy = vi.spyOn(provider, "executeSemanticAtomicBatch")
    const authorize = vi.fn(async () => ({ allowed: true as const, plan: unrestricted() }))
    const prepare = vi.fn(async () => {
      now += 365 * 24 * 60 * 60 * 1000
      return { commands: [updateCommand({ entity, id: "1", values: { title: "x" } })], result: { ok: true } }
    })
    await expect(runOperation({
      operation: createOperationContext({ persistence: provider, runtimeCapabilities, request: request("semantic"), clock }),
      definition: { key: "semantic", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic", authorization: { authorize }, prepare } as never,
      input: {},
    })).rejects.toBeInstanceOf(TimeoutError)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(spy).not.toHaveBeenCalled()
    expect(provider.received).toEqual([])
  })
})
