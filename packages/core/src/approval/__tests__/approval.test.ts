import { describe, expect, it } from "vitest"
import { createOperationContext } from "../../operation/operationContext"
import type { OperationEnvironment } from "../../operation/operationRunContext"
import { createOperation } from "../../operation/createOperation"
import { createOperationInvoker } from "../../operation/operationInvoker"
import { runOperation } from "../../operation/operationPipeline"
import { issueApplyGrant, type ApplyGrant } from "../../operation/applyGrant"
import type { OperationDefinition } from "../../operation/operationDefinition"
import { encodeExecutionScopeId, type Principal, type RequestContext } from "../../domain"
import { freezeRequestContext } from "../../domain/requestContext"
import { Predicate } from "../../domain/predicate"
import { createFieldEncryption } from "../../encryption/fieldEncryption"
import { checkCommand, deleteCommand, insertCommand, updateCommand } from "../../persistence/atomicBatchCommands"
import type { PersistenceProvider, VersionedEntityDescriptor } from "../../persistence/provider"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan } from "../../security/authorizedExecutionPlan"
import { canonicalJsonString } from "../../serialization/canonicalJson"
import { sha256Hex } from "../../serialization/sha256"
import { createApprovalGuardedPersistenceProvider, protectApprovalEntity } from "../../operation/approvalEntities"
import { defineEntity } from "../../entity/defineEntity"
import { createRetentionRunner } from "../../execution/retentionRunner"
import { APPROVAL_DECISION_ENTITY, APPROVAL_ENTITY, APPROVAL_WRITABLE_FIELDS, approvalRetentionPrune, createApprovalService, type ApprovalAction, type ApprovalServiceOptions, type ApprovalView, type OperationApprovalConfig } from ".."
import { createMemory, type Row } from "./memory"
import { createMachineIdentity } from "../../machine-identity"
import { principalRestriction } from "../../domain/principalRestriction"
import { createOperationServices } from "../../operation/operationServices"
import { memoryStore, requestFor, clockAt } from "../../machine-identity/__tests__/harness"

interface Order { id: string; tenantId: string; amount: number; version: number }
const ORDER: VersionedEntityDescriptor<Order> = {
  name: "orders", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, amount: { type: "integer" }, version: { type: "integer" } },
}
type Input = { orderId: string; amount: number; note?: string; password?: string }
const inputSchema = {
  parse(value: unknown): Input {
    const input = value as Input
    if (typeof input?.orderId !== "string" || !Number.isInteger(input.amount)) throw new Error("invalid input")
    return { ...input }
  },
  async parseAsync(value: unknown) { return this.parse(value) },
}

const NOW = "2026-09-10T00:00:00.000Z"
function request(userId: string, tenantId = "tenant-1", operationKey = "orders.amount"): RequestContext {
  const principal: Principal = { id: userId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: NOW } }
  const identity = { actor: principal, subject: principal }
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId,
    authority: {
      identity, correlationId: "correlation-1",
      grant: { grantId: "grant-1", source: { kind: "route", routeKey: operationKey }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: NOW, policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: NOW, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } },
    },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 },
    signal: new AbortController().signal,
  }, new Date(NOW))
}

function setup(options: { transactions?: boolean; approval?: Partial<OperationApprovalConfig<Input>>; service?: Partial<ApprovalServiceOptions>; batchKind?: boolean; fail?: { next: boolean }; authorizeRun?: (operation: { request?: RequestContext }) => { allowed: boolean; plan?: ReturnType<typeof createUnrestrictedMutationPlan> } } = {}) {
  const memory = createMemory(options.transactions === false ? { transactions: false } : {})
  const revoked = new Set<string>()
  const denied = new Set<string>()
  const fail = options.fail ?? { next: false }
  let now = Date.parse(NOW)
  let ids = 0
  const approval: OperationApprovalConfig<Input> = {
    requiredApprovals: ({ input }) => (input.amount > 100 ? 2 : 1),
    expiresInMs: 60_000,
    definitionVersion: 1,
    input: inputSchema,
    capture: async ({ input, operation }) => {
      const order = (await operation.persistence.repository<Order, string>(ORDER).findById(input.orderId))!
      return { resourceType: "order", resourceId: order.id, version: order.version }
    },
    batchGuard: ({ target }) => [checkCommand({ entity: ORDER, id: target.resourceId, expectedVersion: target.version as number })],
    ...options.approval,
  }
  const authorize = async ({ operation }: { operation: { request?: RequestContext } }) => {
    const request = operation.request!
    if (denied.has(`run:${request.identity.actor.id}`)) return { allowed: false }
    return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["id", "tenantId", "amount", "version"]) }) }
  }
  const commands = (input: Input) => [
    updateCommand({ entity: ORDER, id: input.orderId, values: { amount: input.amount } }),
    ...(fail.next ? [checkCommand({ entity: ORDER, id: "absent" })] : []),
  ]
  const common = {
    key: "orders.amount", kind: "mutation" as const, idempotency: { mode: "required" as const }, authorization: { authorize: options.authorizeRun ? async ({ operation }: { operation: { request?: RequestContext } }) => options.authorizeRun!(operation) : authorize }, approval,
    audit: { action: "order.amount", resourceType: "order", auditGuarantee: "atomic" as const, resolveResourceId: ({ input }: { input: Input }) => input.orderId, extractNewValue: ({ input }: { input: Input }) => ({ ...input }), fieldClassification: { note: "omit" as const } },
  }
  const operation = createOperation<Input, number>(options.batchKind
    ? { ...common, atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: ({ input }) => ({ commands: commands(input), result: input.amount }) }
    : {
        ...common, atomicity: { kind: "standard", mode: "required" },
        execute: async ({ operation, input }) => {
          await operation.persistence.repository<Order, string>(ORDER).update(input.orderId, { amount: input.amount }, { optimisticConcurrency: { expectedVersion: (await operation.persistence.repository<Order, string>(ORDER).findById(input.orderId))!.version } })
          if (fail.next) throw new Error("business write failed")
          return input.amount
        },
        atomicBatch: { commands: "semantic", prepare: ({ input }) => ({ commands: commands(input), result: input.amount }) },
      }).definition
  const actions: string[] = []
  const service = createApprovalService({
    operations: [operation],
    authorize: ({ action, operation }) => {
      actions.push(action)
      return !denied.has(`${action}:${operation.request!.identity.actor.id}`)
    },
    resolveIdentity: ({ identity, tenantId }) => (revoked.has(identity.actor.id) ? null : { request: request(identity.actor.id, tenantId), enforceAbac: null }),
    ...options.service,
  })
  const env = (userId: string, tenantId = "tenant-1", operationKey = "orders.amount"): OperationEnvironment => createOperationContext({
    persistence: memory.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, request: request(userId, tenantId, operationKey),
    auditSinkFactory: memory.auditSinkFactory, clock: { now: () => new Date(now) }, idGenerator: () => `id-${++ids}`,
  })
  const seed = () => memory.persistence.repository<Order, string>(ORDER).insert({ id: "order-1", tenantId: "tenant-1", amount: 1, version: 1 })
  const order = () => memory.rows("orders")[0] as unknown as Order
  const change = (amount: number) => memory.persistence.repository<Order, string>(ORDER).update("order-1", { amount }, { optimisticConcurrency: { expectedVersion: 1 } })
  const propose = async (amount = 50, extra: Partial<Input> = {}) => {
    if (memory.rows("orders").length === 0) await seed()
    return service.propose(env("alice"), { operationKey: "orders.amount", input: { orderId: "order-1", amount, ...extra } })
  }
  const approve = (view: ApprovalView, user = "bob") => service.approve(env(user), { approvalId: view.id, inputDigest: view.inputDigest })
  const apply = (view: ApprovalView, user = "carol") => service.apply(env(user), { approvalId: view.id, inputDigest: view.inputDigest })
  const approved = async (amount = 50) => {
    const view = await propose(amount)
    await approve(view)
    if (amount > 100) await approve(view, "dave")
    return view
  }
  const envFor = (context: RequestContext): OperationEnvironment => createOperationContext({
    persistence: memory.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, request: context,
    auditSinkFactory: memory.auditSinkFactory, clock: { now: () => new Date(now) }, idGenerator: () => `id-${++ids}`,
  })
  return { memory, service, operation, env, envFor, seed, order, change, propose, approve, apply, approved, revoked, denied, actions, fail, advance: (ms: number) => { now += ms } }
}

const variants = [
  ["a transaction", {}],
  ["the atomic-batch fallback", { transactions: false }],
  ["an atomic-batch operation on transactions", { batchKind: true }],
  ["an atomic-batch operation without transactions", { batchKind: true, transactions: false }],
] as const

describe.each(variants)("approvals on %s", (_name, variant) => {
  it("holds the change until applied, then writes it once with one audit chain", async () => {
    const t = setup(variant)
    const view = await t.propose(150, { note: "quarter end" })
    expect(view).toMatchObject({ status: "pending", requiredApprovals: 2, proposerId: "alice", operationKey: "orders.amount", target: { resourceType: "order", resourceId: "order-1", version: 1 } })
    expect(t.order().amount).toBe(1)
    expect((await t.approve(view)).status).toBe("pending")
    expect((await t.approve(view, "dave")).status).toBe("approved")
    expect(t.order().amount).toBe(1)
    const outcome = await t.apply(view)
    expect(outcome).toMatchObject({ result: 150, approval: { status: "applied" } })
    expect(t.order()).toMatchObject({ amount: 150, version: 2 })
    await expect(t.apply(view)).rejects.toThrow("is applied")
    expect(t.order().version).toBe(2)
    const audit = t.memory.audit()
    expect(audit.map((record) => [record.action, record.actor.id])).toEqual(expect.arrayContaining([
      ["approval.proposed", "alice"], ["approval.approved", "bob"], ["approval.approved", "dave"], ["order.amount", "alice"], ["approval.applied", "carol"],
    ]))
    expect(audit).toHaveLength(5)
    for (const record of audit) expect(record.metadata).toEqual({ approvalId: view.id, correlationId: view.id })
    expect(JSON.stringify(audit)).not.toContain("quarter end")
  })

  it("keeps the proposal approved when the business write fails, and applies it later", async () => {
    const t = setup(variant)
    const view = await t.approved()
    t.fail.next = true
    await expect(t.apply(view)).rejects.toThrow()
    expect(t.order()).toMatchObject({ amount: 1, version: 1 })
    expect((await t.service.get(t.env("carol"), { approvalId: view.id })).status).toBe("approved")
    expect(t.memory.audit().some((record) => record.action === "approval.applied")).toBe(false)
    t.fail.next = false
    await t.apply(view)
    expect(t.order().amount).toBe(50)
  })

  it("refuses a target that changed after the proposal", async () => {
    const t = setup(variant)
    const view = await t.approved()
    await t.change(7)
    await expect(t.apply(view)).rejects.toThrow("target changed")
    expect(t.order().amount).toBe(7)
  })

  it("counts both of two concurrent final approvals and applies only once", async () => {
    const t = setup(variant)
    const view = await t.propose(150)
    await Promise.all([t.approve(view), t.approve(view, "dave")])
    expect((await t.service.get(t.env("bob"), { approvalId: view.id })).decisions).toHaveLength(2)
    const applies = await Promise.allSettled([t.apply(view), t.apply(view, "erin")])
    expect(applies.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(t.order().version).toBe(2)
  })

  it("never applies a withdrawn proposal", async () => {
    const t = setup(variant)
    const view = await t.propose()
    await Promise.allSettled([t.approve(view), t.service.withdraw(t.env("alice"), { approvalId: view.id })])
    expect((await t.service.get(t.env("alice"), { approvalId: view.id })).status).toBe("withdrawn")
    await expect(t.apply(view)).rejects.toThrow("is withdrawn")
  })
})

describe("who may decide", () => {
  it("never lets the proposer decide, also under another role, and counts each approver once", async () => {
    const t = setup()
    const view = await t.propose(150)
    await expect(t.approve(view, "alice")).rejects.toThrow("proposer")
    await t.approve(view)
    await expect(t.approve(view)).rejects.toThrow("already decided")
    await expect(t.service.reject(t.env("bob"), { approvalId: view.id, inputDigest: view.inputDigest })).rejects.toThrow("already decided")
    expect((await t.service.get(t.env("bob"), { approvalId: view.id })).status).toBe("pending")
  })

  it("needs the digest the approver reviewed", async () => {
    const t = setup()
    const view = await t.propose()
    await expect(t.service.approve(t.env("bob"), { approvalId: view.id, inputDigest: "0".repeat(64) })).rejects.toThrow("digest")
    await t.approve(view)
    await expect(t.service.apply(t.env("carol"), { approvalId: view.id, inputDigest: "0".repeat(64) })).rejects.toThrow("digest")
  })

  it("closes on one rejection, keeping the reason", async () => {
    const t = setup()
    const view = await t.propose(150)
    await t.approve(view)
    expect((await t.service.reject(t.env("dave"), { approvalId: view.id, inputDigest: view.inputDigest, reason: "wrong total" })).status).toBe("rejected")
    await expect(t.approve(view, "erin")).rejects.toThrow("is rejected")
    await expect(t.apply(view)).rejects.toThrow("is rejected")
    expect((await t.service.get(t.env("bob"), { approvalId: view.id })).decisions.at(-1)).toMatchObject({ decision: "reject", reason: "wrong total" })
    expect(t.memory.audit().at(-1)).toMatchObject({ action: "approval.rejected", reason: "wrong total" })
  })

  it("applies separation of duties on top of the built-in rule, when approving and when applying", async () => {
    let strict = false
    const t = setup({ approval: { separationOfDuties: ({ approver }) => !strict && approver.actor.id !== "mallory" } })
    const view = await t.propose()
    await expect(t.approve(view, "mallory")).rejects.toThrow("Separation of duties")
    await t.approve(view)
    strict = true
    await expect(t.apply(view)).rejects.toThrow("Separation of duties")
  })

  it("lets only the proposer withdraw", async () => {
    const t = setup()
    const view = await t.propose()
    await expect(t.service.withdraw(t.env("bob"), { approvalId: view.id })).rejects.toThrow("Only the proposer")
  })

  it("asks the authorizer for each action", async () => {
    const t = setup()
    t.denied.add("propose:alice")
    await expect(t.propose()).rejects.toThrow()
    t.denied.clear()
    const view = await t.propose()
    for (const action of ["approve", "reject", "withdraw", "apply", "read"] satisfies ApprovalAction[]) {
      t.denied.add(`${action}:bob`)
      const call = action === "approve" ? t.approve(view) : action === "reject" ? t.service.reject(t.env("bob"), { approvalId: view.id, inputDigest: view.inputDigest })
        : action === "withdraw" ? t.service.withdraw(t.env("bob"), { approvalId: view.id }) : action === "apply" ? t.apply(view, "bob") : t.service.list(t.env("bob"))
      await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" })
    }
  })

  it("requires the proposer to be allowed to run the operation when proposing and when applying", async () => {
    const t = setup()
    t.denied.add("run:alice")
    await expect(t.propose()).rejects.toMatchObject({ code: "FORBIDDEN" })
    t.denied.clear()
    const view = await t.approved()
    t.denied.add("run:alice")
    await expect(t.apply(view)).rejects.toMatchObject({ code: "FORBIDDEN" })
    t.denied.clear()
    t.revoked.add("alice")
    await expect(t.apply(view)).rejects.toThrow("proposer of this proposal no longer")
    expect(t.order().amount).toBe(1)
  })

  it("requires every counted approver to still be allowed", async () => {
    const t = setup()
    const view = await t.approved(150)
    t.revoked.add("dave")
    await expect(t.apply(view)).rejects.toThrow("approver of this proposal no longer")
    t.revoked.clear()
    t.denied.add("approve:bob")
    await expect(t.apply(view)).rejects.toThrow("may no longer approve")
    expect(t.order().amount).toBe(1)
  })

  it("refuses a resolver answer without an explicit enforcer, or with a broken one", async () => {
    for (const answer of [{}, { enforceAbac: undefined }, { enforceAbac: {} }]) {
      const t = setup({ service: { resolveIdentity: (({ identity }: { identity: { actor: { id: string } } }) => ({ request: request(identity.actor.id), ...answer })) as never } })
      const view = await t.approved()
      await expect(t.apply(view)).rejects.toThrow(/enforceAbac.*Fix:/)
      expect(t.order().amount).toBe(1)
    }
    const bare = setup({ service: { resolveIdentity: (({ identity }: { identity: { actor: { id: string } } }) => request(identity.actor.id)) as never } })
    await expect(bare.apply(await bare.approved())).rejects.toThrow("Fix:")
  })

  it("hands the held operation and each approver their own enforcer, and refuses null for a caller that has one", async () => {
    const seen: string[] = []
    const enforcer = (who: string) => ({ enforce: () => { seen.push(who) } })
    for (const resolved of [true, false]) {
      const t = setup({
        authorizeRun: (operation) => {
          (operation as { enforceAbac?: { enforce(action: string, record: object): void } }).enforceAbac?.enforce("run", {})
          return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["amount"]) }) }
        },
        service: { resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: resolved ? enforcer(identity.actor.id) : null }) },
      })
      const view = await t.approved()
      seen.length = 0
      const run = t.service.apply({ ...t.env("carol"), enforceAbac: enforcer("carol") }, { approvalId: view.id, inputDigest: view.inputDigest })
      if (resolved) {
        await run
        expect(new Set(seen)).toEqual(new Set(["alice"]))
      } else await expect(run).rejects.toThrow("answered enforceAbac: null for the approver, but the caller of apply is held to attribute policies. Fix:")
    }
  })

  it("refuses a resolver that answers nothing, and names what is missing", async () => {
    for (const answer of [null, undefined]) {
      const t = setup({ service: { resolveIdentity: () => answer as never } })
      await expect(t.apply(await t.approved())).rejects.toThrow("The approver of this proposal no longer has the rights it needs.")
    }
    const t = setup({ service: { resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: { enforce: 1 } as never }) } })
    await expect(t.apply(await t.approved())).rejects.toThrow("resolveIdentity answered without enforceAbac for the approver. Fix:")
    const unscoped = setup({ service: { resolveIdentity: () => ({ enforceAbac: null }) as never } })
    await expect(unscoped.apply(await unscoped.approved())).rejects.toThrow("no longer has the rights")
  })

  it("revalidates the held operation with the proposer's revalidator, never the applier's", async () => {
    let applier = 0
    let proposer = 0
    const fact = { factKey: "grade", version: "1", observedAt: NOW, revalidation: { kind: "transaction-check" as const, checkKey: "grade" } }
    for (const resolved of [false, true]) {
      const t = setup({
        authorizeRun: (operation) => ({ allowed: true, plan: createAuthorizedExecutionPlan({ ...createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["amount"]) }), dynamicFacts: [fact] }) }),
        service: { resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: null, ...(resolved ? { authorizationFactRevalidator: { revalidate: async () => { proposer += 1; return true } } as never } : {}) }) },
      })
      const view = await t.approved()
      const environment = { ...t.env("carol"), authorizationFactRevalidator: { revalidate: async () => { applier += 1; return true } } as never }
      const run = t.service.apply(environment, { approvalId: view.id, inputDigest: view.inputDigest })
      if (resolved) await run
      else await expect(run).rejects.toThrow("revalidator")
    }
    expect(applier).toBe(0)
    expect(proposer).toBeGreaterThan(0)
  })

  it("refuses a resolved request for another identity or tenant", async () => {
    for (const forged of [request("alice", "tenant-2"), request("eve")]) {
      const t = setup({ service: { resolveIdentity: () => ({ request: forged!, enforceAbac: null }) } })
      const view = await t.approved()
      await expect(t.apply(view)).rejects.toThrow("no longer has the rights")
    }
  })
})

describe("state", () => {
  it("expires: no decision, no apply, and lists as expired", async () => {
    const t = setup()
    const view = await t.approved()
    t.advance(60_000)
    await expect(t.apply(view)).rejects.toThrow("is expired")
    await expect(t.service.withdraw(t.env("alice"), { approvalId: view.id })).rejects.toThrow("is expired")
    expect((await t.service.list(t.env("bob"), { status: "expired" })).rows).toHaveLength(1)
    expect((await t.service.list(t.env("bob"), { status: "approved" })).rows).toHaveLength(0)
  })

  it("lists by status and resource, newest first", async () => {
    const t = setup()
    const first = await t.propose()
    t.advance(1)
    const second = await t.propose(60)
    await t.approve(first)
    const list = async (query = {}) => (await t.service.list(t.env("bob"), query)).rows.map((row) => row.id)
    expect(await list()).toEqual([second.id, first.id])
    expect(await list({ status: "approved", resourceType: "order", resourceId: "order-1" })).toEqual([first.id])
    expect(await list({ status: "pending", page: 1, pageSize: 1 })).toEqual([second.id])
    expect(await list({ resourceId: "other" })).toEqual([])
    await expect(list({ pageSize: 101 })).rejects.toThrow("pageSize")
    await expect(list({ page: 0 })).rejects.toThrow("page")
  })

  it("does not reveal another tenant's proposal", async () => {
    const t = setup()
    const view = await t.approved()
    const foreign = t.env("mallory", "tenant-2")
    const decide = { approvalId: view.id, inputDigest: view.inputDigest }
    for (const call of [t.service.get, t.service.approve, t.service.reject, t.service.withdraw, t.service.apply]) {
      await expect(call(foreign, decide)).rejects.toMatchObject({ code: "NOT_FOUND", message: "Approval not found" })
    }
    expect((await t.service.list(foreign)).rows).toEqual([])
  })

  it("refuses a changed payload, a changed digest and a changed definition", async () => {
    const change = async (t: ReturnType<typeof setup>, id: string, values: Row) => t.memory.persistence.repository(APPROVAL_ENTITY).updateOneWhere!(Predicate.eq("id", id), values as never)
    const t = setup()
    const view = await t.approved()
    const payload = canonicalJsonString({ orderId: "order-1", amount: 999 })
    await change(t, view.id, { payload })
    await expect(t.apply(view)).rejects.toThrow("does not match its digest")
    // Payload and digest rewritten together: the approvals were given to another digest.
    const digest = sha256Hex(new TextEncoder().encode(payload))
    await change(t, view.id, { inputDigest: digest })
    await expect(t.apply({ ...view, inputDigest: digest })).rejects.toThrow("approvals it requires")
    expect(t.order().amount).toBe(1)

    let version = 1
    const moved = setup()
    const held = await moved.approved()
    const service = createApprovalService({
      operations: [createOperation({ ...moved.operation, approval: { ...moved.operation.approval!, definitionVersion: (version += 1) } } as OperationDefinition<Input, number>).definition],
      authorize: () => true, resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: null }),
    })
    await expect(service.apply(moved.env("carol"), { approvalId: held.id, inputDigest: held.inputDigest })).rejects.toThrow("unknown or has changed")
    await expect(service.approve(moved.env("erin"), { approvalId: held.id, inputDigest: held.inputDigest })).rejects.toThrow("is approved")
    const unknown = createApprovalService({ operations: [], authorize: () => true, resolveIdentity: () => null })
    await expect(unknown.apply(moved.env("carol"), { approvalId: held.id, inputDigest: held.inputDigest })).rejects.toThrow("unknown or has changed")
    await expect(unknown.propose(moved.env("alice"), { operationKey: "orders.amount", input: {} })).rejects.toThrow("not registered")
  })

  it("prunes closed and expired proposals only", async () => {
    const t = setup()
    const open = await t.propose()
    const closed = await t.propose()
    await t.service.withdraw(t.env("alice"), { approvalId: closed.id })
    const applied = await t.approved()
    await t.apply(applied)
    const prune = (olderThanMs: number, at: number) => createRetentionRunner({ prunes: [approvalRetentionPrune(t.memory.persistence, { olderThanMs, now: () => at })] }).run()
    await prune(1_000, Date.parse(NOW) + 500)
    expect(t.memory.rows("approvals")).toHaveLength(3)
    await prune(1_000, Date.parse(NOW) + 2_000)
    expect(t.memory.rows("approvals").map((row) => row.id)).toEqual([open.id])
    expect(t.memory.rows("approval_decisions")).toHaveLength(0)
    await prune(1_000, Date.parse(NOW) + 62_000)
    expect(t.memory.rows("approvals")).toHaveLength(0)
    expect(() => approvalRetentionPrune(t.memory.persistence, { olderThanMs: 0 })).toThrow("olderThanMs")
    expect(() => approvalRetentionPrune(t.memory.persistence, { olderThanMs: 1, limit: 91 })).toThrow("limit")
  })
})

describe("the held input", () => {
  it("is bounded, JSON only, and stable under re-parsing", async () => {
    await expect(setup({ service: { maxPayloadBytes: 10 } }).propose()).rejects.toThrow("larger than 10 bytes")
    await expect(setup({ approval: { input: { parse: () => ({ orderId: "order-1", amount: new Date() }) as never, parseAsync: async () => ({ orderId: "order-1", amount: new Date() }) as never } } }).propose()).rejects.toThrow("cannot be held")
    let parses = 0
    await expect(setup({ approval: { input: { parse: (value: unknown) => value as Input, parseAsync: async (value: unknown) => ({ ...(value as Input), amount: ++parses }) } } }).propose()).rejects.toThrow("idempotent")
  })

  it("refuses credential-like and encrypted values in clear, and seals them with field encryption", async () => {
    await expect(setup().propose(50, { password: "wf-1" })).rejects.toThrow("credential-like or encrypted")
    const writes = [{ name: "orders", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" as const }, tenantId: { type: "string" as const }, note: { type: "string" as const, encrypted: true as const } } }]
    await expect(setup({ approval: { writes } }).propose(50, { note: "wf-1" })).rejects.toThrow("credential-like or encrypted")
    const fieldEncryption = createFieldEncryption({ keys: { currentKey: async () => ({ id: "1", material: new Uint8Array(32).fill(7) }), keyById: async () => ({ id: "1", material: new Uint8Array(32).fill(7) }) } })
    const t = setup({ service: { fieldEncryption } })
    const view = await t.propose(50, { password: "wf-1" })
    expect(JSON.stringify(t.memory.rows("approvals"))).not.toContain("wf-1")
    expect(JSON.stringify(t.memory.audit())).not.toContain("wf-1")
    expect((await t.service.get(t.env("bob"), { approvalId: view.id })).input).toEqual({ orderId: "order-1", amount: 50, password: "wf-1" })
    await t.approve(view)
    await t.apply(view)
    expect(t.order().amount).toBe(50)
  })
})

describe("no way around it", () => {
  const input: Input = { orderId: "order-1", amount: 5 }
  const digest = sha256Hex(new TextEncoder().encode(canonicalJsonString(input)))
  const fields = { approvalId: "a-1", operationKey: "orders.amount", tenantId: "tenant-1", inputDigest: digest, precondition: async () => {}, guard: [] }
  const direct = (t: ReturnType<typeof setup>, grant: unknown, tenant = "tenant-1", value: Input = input) =>
    runOperation({ operation: { ...t.env("alice", tenant), applyGrant: grant as ApplyGrant }, definition: t.operation, input: value })

  it("refuses a direct, nested or composed run", async () => {
    const t = setup()
    await t.seed()
    await expect(direct(t, undefined)).rejects.toThrow("requires approval")
    await expect(createOperationInvoker(t.env("alice")).invoke(t.operation, input)).rejects.toThrow("requires approval")
    await expect(createOperationInvoker({ ...t.env("alice"), applyGrant: issueApplyGrant(fields) }).invoke(t.operation, input)).rejects.toThrow("requires approval")
    const parent = createOperation({
      key: "orders.parent", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async () => ({ allowed: true }) },
      execute: async ({ operation }) => operation.invoke(t.operation, input),
    }).definition
    await expect(runOperation({ operation: { ...t.env("alice", "tenant-1", "orders.parent"), requireMutationPlan: false, applyGrant: issueApplyGrant(fields) }, definition: parent, input: {} })).rejects.toThrow("requires approval")
    expect(t.order().version).toBe(1)
  })

  it("accepts only the issued grant, for its operation, tenant and input, once", async () => {
    const t = setup()
    await t.seed()
    const grant = issueApplyGrant(fields)
    for (const forged of [{ ...fields }, { ...grant }, JSON.parse(JSON.stringify(grant)), Object.create(grant), grant as unknown as string + ""]) {
      await expect(direct(t, forged)).rejects.toThrow("requires approval")
    }
    await expect(direct(t, issueApplyGrant({ ...fields, operationKey: "orders.other" }))).rejects.toThrow("requires approval")
    await expect(direct(t, grant, "tenant-2")).rejects.toThrow("requires approval")
    await expect(direct(t, grant, "tenant-1", { ...input, amount: 6 })).rejects.toThrow("requires approval")
    await expect(direct(t, grant)).resolves.toBe(5)
    await expect(direct(t, grant)).rejects.toThrow("requires approval")
  })

  it("keeps an operation from writing the approval records", async () => {
    const t = setup()
    const view = await t.propose()
    const forge = createOperation({
      key: "forge", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async () => ({ allowed: true }) },
      execute: async ({ operation }) => {
        const approvals = operation.persistence.repository(APPROVAL_ENTITY)
        const attempts = [
          () => approvals.updateOneWhere!(Predicate.eq("id", view.id), { status: "approved" } as never),
          () => operation.persistence.repository(APPROVAL_DECISION_ENTITY).insert({ id: "d-1" }),
          () => operation.persistence.repository({ ...APPROVAL_ENTITY }).delete(view.id),
        ]
        const results = []
        for (const attempt of attempts) results.push(await Promise.resolve().then(attempt as () => Promise<unknown>).then(() => "written", (error: Error) => error.message))
        return { results, read: await approvals.findById(view.id) }
      },
    }).definition
    const outcome = await runOperation({ operation: { ...t.env("alice", "tenant-1", "forge"), requireMutationPlan: false }, definition: forge, input: {} })
    expect(outcome.results).toHaveLength(3)
    for (const result of outcome.results) expect(result).toContain("requires approval")
    expect(outcome.read).toMatchObject({ status: "pending" })
    expect(APPROVAL_WRITABLE_FIELDS.has("status")).toBe(true)
  })

  it("guards an entity that requires approval against repository and batch writes, also nested", async () => {
    const ledger = { name: "ledger_entries", primaryKey: "id" as const, fields: { id: { type: "string" as const } } }
    defineEntity({ moduleKey: "ledger", entity: ledger, entityScope: { kind: "system", acknowledged: true }, policy: { skipCapabilityCheck: true }, approval: "required", routes: { create: false, update: false, delete: false } })
    const t = setup()
    const base = { kind: "mutation" as const, idempotency: { mode: "required" as const }, authorization: { authorize: async () => ({ allowed: true }) } }
    const write = createOperation({ ...base, key: "ledger.write", atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }) => operation.persistence.repository(ledger).insert({ id: "1" }) }).definition
    const nested = createOperation({ ...base, key: "ledger.nested", atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }) => operation.invoke(write, {}) }).definition
    const batches = [insertCommand({ entity: ledger, values: { id: "1" } }), updateCommand({ entity: { ...ledger, fields: ["id", "x"] }, id: "1", values: { x: 1 } }), deleteCommand({ entity: ledger, id: "1" })].map((command, index) =>
      createOperation({ ...base, key: `ledger.batch${index}`, atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: () => ({ commands: [command], result: null }) }).definition)
    for (const definition of [write, nested, ...batches] as OperationDefinition<object, unknown>[]) {
      const environment = { ...t.env("alice", "tenant-1", definition.key), requireMutationPlan: false }
      await expect(runOperation({ operation: environment, definition, input: {} })).rejects.toThrow("Writing ledger_entries requires approval")
    }
    expect(t.memory.rows("ledger_entries")).toEqual([])
    const opaque = createOperation({ ...base, key: "ledger.opaque", atomicity: { kind: "atomic-batch" }, prepare: () => ({ commands: [{}], result: null }) }).definition
    const provider = { ...t.memory.persistence, capabilities: { ...t.memory.persistence.capabilities, atomicBatch: true }, executeAtomicBatch: async () => [] } as unknown as PersistenceProvider
    await expect(runOperation({ operation: { ...t.env("alice", "tenant-1", "ledger.opaque"), persistence: provider, requireMutationPlan: false }, definition: opaque, input: {} })).rejects.toThrow("opaque batch command requires approval")
  })

  it("lets the applied operation write an entity that requires approval", async () => {
    const vault = { name: "vault_entries", primaryKey: "id" as const, fields: { id: { type: "string" as const } } }
    defineEntity({ moduleKey: "vault", entity: vault, entityScope: { kind: "system", acknowledged: true }, policy: { skipCapabilityCheck: true }, approval: "required", routes: { create: false, update: false, delete: false } })
    const t = setup()
    await t.seed()
    const write = createOperation({
      key: "vault.write", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async () => ({ allowed: true }) },
      approval: { requiredApprovals: 1, expiresInMs: 1_000, definitionVersion: 1, input: inputSchema, capture: () => ({ resourceType: "vault", resourceId: "1", version: "a" }) },
      execute: async ({ operation }) => { await operation.persistence.repository(vault).insert({ id: "1" }) },
    } as OperationDefinition<Input, void>).definition
    const service = createApprovalService({ operations: [write], authorize: () => true, resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: null }) })
    const environment = (user: string) => ({ ...t.env(user), requireMutationPlan: false })
    const view = await service.propose(environment("alice"), { operationKey: "vault.write", input })
    await service.approve(environment("bob"), { approvalId: view.id, inputDigest: view.inputDigest })
    await service.apply(environment("carol"), { approvalId: view.id, inputDigest: view.inputDigest })
    expect(t.memory.rows("vault_entries")).toHaveLength(1)
    expect(t.memory.transactions.at(-1)).toMatchObject({ isolationLevel: "serializable" })
  })

  it("refuses generated write routes on an entity that requires approval", () => {
    const entity = { name: "payouts", primaryKey: "id" as const, fields: { id: { type: "string" as const } } }
    const define = (extra: object) => () => defineEntity({ moduleKey: "payouts", entity, entityScope: { kind: "system", acknowledged: true }, policy: { skipCapabilityCheck: true }, ...extra })
    for (const route of ["create", "update", "delete"]) {
      expect(define({ approval: "required", routes: { create: false, update: false, delete: false, [route]: true } })).toThrow("Fix: set routes.create")
    }
    expect(define({ approval: "always", routes: { create: false, update: false, delete: false } })).toThrow('approval must be "required"')
  })
})

describe("the guarded provider", () => {
  const PROTECTED: VersionedEntityDescriptor<Row> = { name: "guarded-rows", primaryKey: "id", versionField: "version", fields: { id: { type: "string" }, version: { type: "integer" } } }
  const defineProtected = () => protectApprovalEntity(PROTECTED)
  const run = async (items: readonly unknown[]) => items
  const provider = { dialect: "memory", capabilities: {}, connection: "raw", repository: () => ({ insert: () => "written" }), executeSemanticAtomicBatch: run, executeAtomicBatch: run, runInSavepoint: run } as unknown as PersistenceProvider
  const guarded = createApprovalGuardedPersistenceProvider(provider) as unknown as Record<string, (...args: unknown[]) => unknown> & { connection: string }

  it("passes through what it does not guard", () => {
    expect(guarded.connection).toBe("raw")
    expect((guarded.repository!({ name: "unprotected" }) as { insert(): string }).insert()).toBe("written")
    expect(guarded.runInSavepoint).toBeUndefined()
  })

  it("refuses a batch that writes a protected entity, or one it cannot inspect", async () => {
    defineProtected()
    await expect(guarded.executeSemanticAtomicBatch!([checkCommand({ entity: PROTECTED, id: "a", expectedVersion: 1 })])).resolves.toHaveLength(1)
    expect(() => guarded.executeSemanticAtomicBatch!([deleteCommand({ entity: PROTECTED, id: "a" })])).toThrow(/requires approval/)
    expect(() => guarded.executeAtomicBatch!([{}])).toThrow(/requires approval/)
  })
})

describe("the operation manifest", () => {
  it("describes the service's operations, and the approval of a held one, without running apply itself", async () => {
    const t = setup()
    const operations = t.service.operations
    expect(Object.values(operations).map((runner) => runner.key)).toEqual(["propose", "approve", "reject", "withdraw", "apply", "get", "list"].map((name) => `xonava.approvals.${name}`))
    const view = await t.approved()
    const environment = t.env("carol", "tenant-1", "xonava.approvals.apply")
    await expect(runOperation({ operation: { ...environment, requireMutationPlan: false }, definition: operations.apply.definition, input: { approvalId: view.id, inputDigest: view.inputDigest } })).rejects.toThrow("Fix: call service.apply")
    await operations.apply.run({ operation: t.env("carol"), input: { approvalId: view.id, inputDigest: view.inputDigest } })
    expect(t.order().amount).toBe(50)
  })
})

describe("definitions", () => {
  const base = setup().operation as unknown as Record<string, unknown> & { approval: Record<string, unknown> }
  const define = (approval: unknown, extra: object = {}) => () => createOperation({ ...base, approval, ...extra } as never)

  it.each([
    ["requiredApprovals", 0], ["requiredApprovals", 11], ["requiredApprovals", 1.5], ["expiresInMs", 0], ["definitionVersion", 0],
    ["capture", undefined], ["input", {}], ["separationOfDuties", 1], ["batchGuard", 1], ["writes", {}], ["batchGuard", undefined], ["surprise", 1],
  ])("refuses approval.%s = %j with a fix", (key, value) => {
    expect(define({ ...base.approval, [key]: value })).toThrow("Fix:")
  })

  it("refuses approval that is not an object, on a read, or with opaque batch commands", () => {
    expect(define(true)).toThrow("Fix:")
    expect(() => createOperation({ key: "orders.read", kind: "read", exposure: "internal", execute: () => null, approval: base.approval } as never)).toThrow("only a mutation")
    expect(define(base.approval, { atomicBatch: { prepare: () => ({ commands: [], result: 0 }) } })).toThrow("semantic commands")
  })

  it("refuses a computed requirement out of range and a guard that does not check the target", async () => {
    await expect(setup({ approval: { requiredApprovals: () => 0 } }).propose()).rejects.toThrow("from 1 to 10")
    for (const batchGuard of [() => [], () => [checkCommand({ entity: ORDER, id: "order-1" })], () => [deleteCommand({ entity: ORDER, id: "order-1", expectedVersion: 1 }) as never]]) {
      const t = setup({ transactions: false, approval: { batchGuard } })
      const view = await t.approved()
      await expect(t.apply(view)).rejects.toThrow("does not check the target")
    }
    await expect(setup({ approval: { capture: () => ({ resourceType: "order" }) as never } }).propose()).rejects.toThrow("did not return")
    expect(() => createApprovalService({ operations: [createOperation({ ...base, approval: undefined } as never).definition], authorize: () => true, resolveIdentity: () => null })).toThrow("declares none")
    const operation = setup().operation
    expect(() => createApprovalService({ operations: [operation, operation], authorize: () => true, resolveIdentity: () => null })).toThrow("twice")
    expect(() => createApprovalService({ operations: [], authorize: () => true } as never)).toThrow("Fix:")
    expect(() => createApprovalService({ operations: [], authorize: () => true, resolveIdentity: () => null, maxPayloadBytes: 0 })).toThrow("maxPayloadBytes")
  })
})

describe("proposals made and decided with API keys", () => {
  const ALL = ["orders.amount", "xonava.approvals.propose", "xonava.approvals.approve", "xonava.approvals.apply"]
  const scopesOf = (...operations: string[]) => operations.map((key) => `operation:${key}`)

  async function keys(authorizeRun?: Parameters<typeof setup>[0] extends infer O ? O extends { authorizeRun?: infer A } ? A : never : never) {
    const clock = clockAt(NOW)
    const identity = createMachineIdentity({
      store: memoryStore().store, environment: { runtimeCapabilities: { deferredExecution: false, cache: false }, services: createOperationServices({ clock }) },
      authorize: () => true, scopes: { operations: ALL, entities: {} },
    })
    const admin = requestFor(request("admin").identity, { kind: "tenant", tenantId: "tenant-1" }, "admin", clock)
    const t = setup({ ...(authorizeRun ? { authorizeRun } : {}), service: {
      authorityRevalidator: identity.authorityRevalidator(),
      // The host builds the context from the identity it is given, which carries the key's restriction.
      resolveIdentity: ({ identity: stored }) => ({ request: stored.actor.kind === "service" ? requestFor(stored, { kind: "tenant", tenantId: "tenant-1" }, "orders.amount", clock) : request(stored.actor.id), enforceAbac: null }),
    } })
    await t.seed()
    const key = async (name: string, ...scopes: string[]) => {
      const account = await identity.createAccount(admin, { name, owner: "o" })
      const issued = await identity.createKey(admin, { accountId: account.id, scopes: scopesOf(...scopes) })
      const caller = await identity.authenticate(issued.secret!.reveal())
      return { account, keyId: issued.key.keyId, env: t.envFor(requestFor(caller.identity, caller.scope, "orders.amount", clock)), identity: caller.identity }
    }
    const input = { operationKey: "orders.amount", input: { orderId: "order-1", amount: 50 } }
    return { t, identity, admin, key, input, clock }
  }
  const act = (view: ApprovalView) => ({ approvalId: view.id, inputDigest: view.inputDigest })

  it("refuses to propose an operation the key's scopes do not name", async () => {
    const k = await keys()
    const proposer = await k.key("p", "xonava.approvals.propose")
    await expect(k.t.service.propose(proposer.env, k.input)).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
  })

  it("runs what a key proposed under that key's restriction when someone else applies it", async () => {
    const ran: unknown[] = []
    const k = await keys((operation) => {
      const identity = operation.request!.identity
      ran.push(principalRestriction(identity.actor)?.operations)
      return { allowed: true, plan: createUnrestrictedMutationPlan({ identity, scope: operation.request!.scope, writableFields: new Set(["id", "tenantId", "amount", "version"]) }) }
    })
    const proposer = await k.key("p", "xonava.approvals.propose", "orders.amount")
    const view = await k.t.service.propose(proposer.env, k.input)
    await k.t.approve(view)
    ran.length = 0
    await k.t.apply(view) // carol, a person, applies it
    expect(k.t.order().amount).toBe(50)
    expect(ran.length).toBeGreaterThan(0)
    for (const operations of ran) expect(operations).toEqual(["orders.amount", "xonava.approvals.propose"])
  })

  it("refuses apply once the proposing key is revoked or its account disabled", async () => {
    for (const stop of ["revoke", "disable"] as const) {
      const k = await keys()
      const proposer = await k.key("p", "xonava.approvals.propose", "orders.amount")
      const view = await k.t.service.propose(proposer.env, k.input)
      await k.t.approve(view)
      if (stop === "revoke") await k.identity.revokeKey(k.admin, { keyId: proposer.keyId })
      else await k.identity.setAccountStatus(k.admin, { accountId: proposer.account.id, status: "disabled" })
      await expect(k.t.apply(view)).rejects.toMatchObject({ code: "FORBIDDEN" })
      expect(k.t.order().amount).toBe(1)
    }
  })

  it("lets a key approve only when its scopes name approve, and refuses apply once that key is revoked", async () => {
    const k = await keys()
    const view = await k.t.service.propose(k.t.env("alice"), k.input)
    const without = await k.key("a", "orders.amount", "xonava.approvals.apply")
    await expect(k.t.service.approve(without.env, act(view))).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
    const approver = await k.key("b", "xonava.approvals.approve")
    await k.t.service.approve(approver.env, act(view))
    await k.identity.revokeKey(k.admin, { keyId: approver.keyId })
    await expect(k.t.apply(view)).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(k.t.order().amount).toBe(1)
  })

  it("refuses an identity resolved without the key's restriction, or with no way to check the key", async () => {
    const k = await keys()
    const proposer = await k.key("p", "xonava.approvals.propose", "orders.amount")
    const view = await k.t.service.propose(proposer.env, k.input)
    await k.t.approve(view)
    const service = (options: Partial<ApprovalServiceOptions>) => createApprovalService({ operations: [k.t.operation], authorize: () => true, ...options } as ApprovalServiceOptions)
    // Same account id, no restriction: the scopes would be lost.
    const widened = service({ authorityRevalidator: k.identity.authorityRevalidator(), resolveIdentity: ({ identity }) => ({ request: request(identity.actor.id), enforceAbac: null }) })
    await expect(widened.apply(k.t.env("carol"), act(view))).rejects.toMatchObject({ code: "FORBIDDEN" })
    const unchecked = service({ resolveIdentity: ({ identity }) => ({ request: identity.actor.kind === "service" ? requestFor(identity, { kind: "tenant", tenantId: "tenant-1" }, "orders.amount", k.clock) : request(identity.actor.id), enforceAbac: null }) })
    await expect(unchecked.apply(k.t.env("carol"), act(view))).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    expect(k.t.order().amount).toBe(1)
  })
})
