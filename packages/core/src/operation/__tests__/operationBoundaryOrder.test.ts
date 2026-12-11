import { describe, expect, it } from "vitest"
import { runOperation } from "../operationPipeline"
import { createOperationContext } from "../operationContext"
import { encodeExecutionScopeId, type Principal, type RequestContext } from "../../domain"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import { createAuthorizedExecutionPlan } from "../../security"

/**
 * Pins the operation boundary order specified in docs/spec/operation-ordering.md
 * (the in-pipeline steps). If this sequence changes, the spec must change with it.
 * Idempotency reservation and finalization belong to the HTTP write handler and are
 * pinned by the adapters test `operationBoundaryOrder.test.ts`.
 */
const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 }
const now = new Date("2026-09-10T00:00:00.000Z")
const authenticatedAt = "2026-09-10T00:00:00.000Z"
const actor: Principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt } }
const scope = { kind: "tenant", tenantId: "tenant-1" } as const

function request(): RequestContext {
  return {
    requestId: "request-1", correlationId: "correlation-1", identity: { actor, subject: actor }, scope, scopeId: encodeExecutionScopeId(scope),
    route: { routeKey: "operation-test", definitionVersion: 1, operationKey: "ordered" }, signal: new AbortController().signal,
  } as never
}

function plan() {
  return createAuthorizedExecutionPlan({
    identity: { actor, subject: actor }, scope, action: "records.write", operationKind: "mutation",
    readableFields: new Set(["ok"]), writableFields: new Set(["status"]), obligations: [],
    dynamicFacts: [{ factKey: "membership", version: "1", observedAt: authenticatedAt, revalidation: { kind: "transaction-check", checkKey: "membership" } }],
    policy: { key: "policy", version: 1, digest: "a".repeat(64) },
  } as never)
}

function provider(log: string[]): InteractiveTransactionProvider {
  const self: InteractiveTransactionProvider = {
    dialect: "memory", capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: () => { throw new Error("unused") },
    runInTransaction: (async (work: (scoped: PersistenceProvider) => Promise<unknown>) => {
      log.push("transaction.begin")
      try {
        const result = await work(self)
        log.push("transaction.commit")
        return result
      } catch (error) {
        log.push("transaction.rollback")
        throw error
      }
    }) as InteractiveTransactionProvider["runInTransaction"],
  }
  return self
}

type FailAt = "execute" | "revalidate" | "audit" | "marker"

function setup(log: string[], failAt?: FailAt) {
  const fail = (step: FailAt) => { if (failAt === step) throw new Error(`${step} failed`) }
  const environment = createOperationContext({
    strictEffectTyping: false,
    persistence: provider(log), runtimeCapabilities: { deferredExecution: true, cache: true }, request: request(),
    clock: { now: () => now }, idGenerator: () => "id-1",
    authorizationFactRevalidator: { revalidate: async () => { log.push("post-image.check"); fail("revalidate"); return true } },
    auditSinkFactory: { create: () => ({ write: async () => { log.push("audit.write"); fail("audit") } }) },
    outboxSinkFactory: { create: () => ({ append: async () => { log.push("outbox.append") } }) },
    commitMarkers: [{ name: "idempotency-commit", commit: async () => { log.push("idempotency.receipt"); fail("marker") } }],
  } as never)
  const definition = {
    key: "ordered", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" },
    authorization: { authorize: async () => { log.push("pre-image.authorize"); return { allowed: true, plan: plan() } } },
    before: [async ({ input }: { input: unknown }) => { log.push("before.hook"); return input }],
    execute: async ({ operation }: { operation: { addDurableEffect(effect: unknown): void; addBestEffortEffect(name: string, run: () => Promise<void>): void } }) => {
      log.push("mutation")
      fail("execute")
      operation.addDurableEffect({ name: "durable", outbox: { kind: "internal", type: "ordered.done", version: 1, tenantId: "tenant-1", scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "record", aggregateId: "r", payload: {}, idempotencyKey: "k" } })
      operation.addBestEffortEffect("best-effort", async () => { log.push("effect.best-effort") })
      return { ok: true }
    },
    after: [async ({ result }: { result: unknown }) => { log.push("after.hook"); return result }],
    audit: { action: "records.write", resourceType: "record", resolveResourceId: () => "r", auditGuarantee: "atomic" },
    afterCommit: async () => { log.push("afterCommit.hook") },
  } as never
  return { environment, definition }
}

describe("operation boundary order", () => {
  it("runs every boundary in the specified order and nothing durable precedes the transaction", async () => {
    const log: string[] = []
    const { environment, definition } = setup(log)
    await runOperation({ operation: environment, definition, input: {}, onBusinessResult: async () => { log.push("onBusinessResult") } })
    expect(log).toEqual([
      "transaction.begin",
      "pre-image.authorize",
      "before.hook",
      "mutation",
      "post-image.check",
      "after.hook",
      "audit.write",
      "outbox.append",
      "idempotency.receipt",
      "transaction.commit",
      "onBusinessResult",
      "afterCommit.hook",
      "effect.best-effort",
    ])
  })

  it.each(["execute", "revalidate", "audit", "marker"] as const)("never runs post-commit work when %s fails before commit", async (failAt) => {
    const log: string[] = []
    const { environment, definition } = setup(log, failAt)
    await expect(runOperation({ operation: environment, definition, input: {}, onBusinessResult: async () => { log.push("onBusinessResult") } })).rejects.toThrow(`${failAt} failed`)
    expect(log.at(-1)).toBe("transaction.rollback")
    expect(log).not.toContain("transaction.commit")
    expect(log).not.toContain("afterCommit.hook")
    expect(log).not.toContain("effect.best-effort")
    expect(log).not.toContain("onBusinessResult")
  })

  it("denies before any mutation or hook runs", async () => {
    const log: string[] = []
    const { environment } = setup(log)
    const denied = { key: "ordered", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization: { authorize: async () => { log.push("pre-image.authorize"); return { allowed: false, reason: "no" } } }, execute: async () => { log.push("mutation") } } as never
    await expect(runOperation({ operation: environment, definition: denied, input: {} })).rejects.toThrow()
    expect(log).toEqual(["transaction.begin", "pre-image.authorize", "transaction.rollback"])
  })
})
