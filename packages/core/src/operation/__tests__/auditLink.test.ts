import { describe, expect, it } from "vitest"
import { runOperation } from "../operationPipeline"
import { createOperationContext } from "../operationContext"
import { encodeExecutionScopeId, type Principal, type RequestContext } from "../../domain"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import type { AuditRecord, AuditSink } from "../../events/durability/audit"

const actor: Principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const scope = { kind: "tenant", tenantId: "acme" } as const
const request = { requestId: "r", correlationId: "c", identity: { actor, subject: actor }, scope, scopeId: encodeExecutionScopeId(scope) } as unknown as RequestContext
const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 }

function transactional(): InteractiveTransactionProvider {
  const self = { dialect: "memory", capabilities, repository: () => { throw new Error("not used") }, runInTransaction: async (work: (scoped: unknown) => unknown) => work(self) } as unknown as InteractiveTransactionProvider
  return self
}

const allow = { authorize: async () => ({ allowed: true as const }) }
const definition = (audit: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  key: "item.create", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
  audit: { action: "item.created", resourceType: "item", auditGuarantee: "atomic", required: true, link: "transaction", resolveResourceId: () => "i1", ...audit },
  execute: async () => "ok",
  ...extra,
}) as never

function environment(persistence: PersistenceProvider, sink: Partial<AuditSink> | undefined, written: AuditRecord[]) {
  return {
    ...createOperationContext({ persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, requireMutationPlan: false, ...(sink ? { auditSinkFactory: { create: () => ({ write: async (record: AuditRecord) => { written.push(record) }, ...sink }) } } : {}) }),
    request,
  }
}

describe("audit.link: \"transaction\"", () => {
  it("hands the sink a record that asks to be linked, and nothing on a deferred declaration", async () => {
    const written: AuditRecord[] = []
    await runOperation({ operation: environment(transactional(), { linksInTransaction: true }, written), definition: definition(), input: {} })
    await runOperation({ operation: environment(transactional(), { linksInTransaction: true }, written), definition: definition({ link: "deferred" }), input: {} })
    await runOperation({ operation: environment(transactional(), {}, written), definition: definition({ link: undefined }), input: {} })
    expect(written.map((record) => record.link)).toEqual(["transaction", undefined, undefined])
    expect(written.slice(1).every((record) => !("link" in record))).toBe(true)
  })

  it("is refused before execute when the sink does not declare that it links", async () => {
    let ran = false
    const operation = definition({}, { execute: async () => { ran = true; return "ok" } })
    for (const sink of [{}, { linksInTransaction: false }, { linksInTransaction: "yes" as never }]) {
      const written: AuditRecord[] = []
      await expect(runOperation({ operation: environment(transactional(), sink, written), definition: operation, input: {} })).rejects.toThrow(/does not link/)
      expect(written).toEqual([])
    }
    expect(ran).toBe(false)
  })

  it.each([
    ["a best-effort audit", { auditGuarantee: "best-effort", required: false }],
    ["a durable audit", { auditGuarantee: "durable" }],
    ["no guarantee", { auditGuarantee: undefined, required: false }],
    ["a fallback", { required: false, fallbackAuditGuarantee: "best-effort" }],
  ])("is refused at definition with %s, naming the fix", async (_name, audit) => {
    await expect(runOperation({ operation: environment(transactional(), { linksInTransaction: true }, []), definition: definition(audit), input: {} })).rejects.toThrow(/audit\.link "transaction".*Fix:/)
  })

  it("refuses an unknown link mode", async () => {
    await expect(runOperation({ operation: environment(transactional(), { linksInTransaction: true }, []), definition: definition({ link: "inline" }), input: {} })).rejects.toThrow(/Invalid audit link mode/)
  })

  it("on an atomic batch asks the provider for the capability and puts the request on the batched record", async () => {
    const plans: { items: { kind: string; record?: AuditRecord }[] }[] = []
    const provider = (links: boolean) => ({ dialect: "memory", capabilities: { ...capabilities, interactiveTransactions: false, atomicBatch: true, ...(links ? { auditInlineLink: true } : {}) }, repository: () => { throw new Error("not used") }, executeAtomicBatch: async (plan: (typeof plans)[number]) => { plans.push(plan); return plan.items.map((item) => ({ kind: item.kind, result: item })) } }) as unknown as PersistenceProvider
    const batch = definition({}, { atomicity: { kind: "atomic-batch" }, prepare: async () => ({ commands: [], result: "ok" }) })
    delete (batch as { execute?: unknown }).execute
    await expect(runOperation({ operation: environment(provider(false), undefined, []), definition: batch, input: {} })).rejects.toThrow(/provider does not link/)
    expect(plans).toEqual([])
    await runOperation({ operation: environment(provider(true), undefined, []), definition: batch, input: {} })
    expect(plans[0]!.items.map((item) => [item.kind, item.record?.link])).toEqual([["audit", "transaction"]])
  })
})
