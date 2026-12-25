import { APPROVAL_ENTITY, approvalRetentionPrune, createApprovalService, type ApprovalTarget, type ApprovalView } from "@xonava/core/approval"
import { encodeExecutionScopeId, ForbiddenError, freezeRequestContext, Predicate, type Principal, type RequestContext } from "@xonava/core/domain"
import { createOperation, createOperationContext, type OperationEnvironment } from "@xonava/core/operation"
import { checkCommand, updateCommand, type PersistenceProvider, type VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan, type AbacWriteEnforcer } from "@xonava/core/security"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

export interface ApprovalContractOrder { id: string; tenantId: string; amount: number; version: number }

/** The business entity of the contract. Map it to a table with columns for `id`, `tenantId`, `amount` and `version`. */
export const APPROVAL_CONTRACT_ORDER: VersionedEntityDescriptor<ApprovalContractOrder> = {
  name: "approval_contract_orders", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, amount: { type: "integer" }, version: { type: "integer" } },
}

export interface ApprovalContractHarness {
  /** A provider with the approval entities and `APPROVAL_CONTRACT_ORDER` registered. It needs at least two connections. */
  readonly persistence: PersistenceProvider
  readonly auditSinkFactory: NonNullable<OperationEnvironment["auditSinkFactory"]>
  reset(): Promise<void>
  /** Every audit record written since the last reset. */
  audit(): Promise<readonly { readonly action: string; readonly metadata?: unknown }[]>
  close?(): Promise<void>
}

export interface ApprovalContractOptions {
  readonly label: string
  setup(): Promise<ApprovalContractHarness> | ApprovalContractHarness
  /**
   * Whether two units of work can be in progress at once, so the race cases can hold one open while another runs. `false` for a
   * provider that serializes its transactions.
   */
  readonly interleaves: boolean
}

type Input = { orderId: string; amount: number }
const inputSchema = { parse: (value: unknown) => ({ ...(value as Input) }), parseAsync: async (value: unknown) => ({ ...(value as Input) }) }
const NOW = "2026-01-01T00:00:00.000Z"

function request(userId: string, tenantId = "tenant-1"): RequestContext {
  const principal: Principal = { id: userId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: NOW } }
  const identity = { actor: principal, subject: principal }
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId,
    authority: {
      identity, correlationId: "correlation-1",
      grant: { grantId: "grant-1", source: { kind: "route", routeKey: "contract" }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: NOW, policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: NOW, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } },
    },
    route: { routeKey: "contract", operationKey: "contract", definitionVersion: 1 },
    signal: new AbortController().signal,
  }, new Date(NOW))
}

/** Holds the first `parties` arrivals until all of them are there; later arrivals pass. */
function barrier(parties: number) {
  let waiting = 0
  let open: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return () => {
    waiting += 1
    if (waiting >= parties) open()
    return opened
  }
}

/** The behaviour every persistence provider must give the approval service: the in-memory, PostgreSQL, MySQL and D1 runs share it. */
export function runApprovalContractTests(options: ApprovalContractOptions): void {
  describe(`approvals on ${options.label}`, () => {
    let harness: ApprovalContractHarness
    let offset = 0
    let ids = 0
    let failNext = false
    /** Awaited inside the capture, which runs within the applying unit of work, for the race cases. */
    let holdCapture: (() => Promise<unknown>) | undefined
    /** Awaited after an approval has read the proposal and its decisions, before it writes. */
    let holdDecision: (() => Promise<unknown>) | undefined
    const revoked = new Set<string>()
    /** Policy answers, `<action>:<user>`; `abac` says whether the resolver hands out enforcers. */
    const policyDenied = new Set<string>()
    let abac = false
    const enforcerFor = (userId: string): AbacWriteEnforcer => ({
      enforce(action) { if (policyDenied.has(`${action}:${userId}`)) throw new ForbiddenError(`The policy of ${userId} denies ${action}.`) },
    })

    const orders = () => harness.persistence.repository<ApprovalContractOrder, string>(APPROVAL_CONTRACT_ORDER)
    const order = async () => (await orders().findById("order-1"))!

    const definition = (kind: "standard" | "atomic-batch") => {
      const commands = (input: Input, version: number) => [
        updateCommand({ entity: APPROVAL_CONTRACT_ORDER, id: input.orderId, values: { amount: input.amount }, expectedVersion: version }),
        ...(failNext ? [checkCommand({ entity: APPROVAL_CONTRACT_ORDER, id: "absent" })] : []),
      ]
      // A batch is prepared without repositories, so it reads through the harness.
      const prepare = async ({ input }: { input: Input }) => ({ commands: commands(input, (await orders().findById(input.orderId))!.version), result: input.amount })
      const common = {
        key: `contract.${kind}`, kind: "mutation" as const, idempotency: { mode: "required" as const },
        authorization: {
          authorize: async ({ operation }: { operation: { request?: RequestContext; enforceAbac?: AbacWriteEnforcer } }) => {
            operation.enforceAbac?.enforce("run", {})
            return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["id", "tenantId", "amount", "version"]) }) }
          },
        },
        audit: { action: "order.amount", resourceType: "order", auditGuarantee: "atomic" as const, resolveResourceId: ({ input }: { input: Input }) => input.orderId },
        approval: {
          requiredApprovals: ({ input }: { input: Input }) => (input.amount > 100 ? 2 : 1),
          expiresInMs: 60_000, definitionVersion: 1, input: inputSchema,
          capture: async ({ input, operation }: { input: Input; operation: { persistence: { repository: PersistenceProvider["repository"] } } }) => {
            const current = (await operation.persistence.repository<ApprovalContractOrder, string>(APPROVAL_CONTRACT_ORDER).findById(input.orderId))!
            await holdCapture?.()
            return { resourceType: "order", resourceId: current.id, version: current.version }
          },
          separationOfDuties: async () => {
            await holdDecision?.()
            return true
          },
          batchGuard: ({ target }: { target: ApprovalTarget }) => [checkCommand({ entity: APPROVAL_CONTRACT_ORDER, id: target.resourceId, expectedVersion: target.version as number })],
        },
      }
      return createOperation<Input, number>((kind === "atomic-batch"
        ? { ...common, atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare }
        : {
            ...common, atomicity: { kind: "standard", mode: "required" },
            execute: async ({ operation, input }: { operation: { persistence: { repository: PersistenceProvider["repository"] }; enforceAbac?: AbacWriteEnforcer }; input: Input }) => {
              operation.enforceAbac?.enforce("write", {})
              const repository = operation.persistence.repository<ApprovalContractOrder, string>(APPROVAL_CONTRACT_ORDER)
              const current = (await repository.findById(input.orderId))!
              await repository.update(input.orderId, { amount: input.amount }, { optimisticConcurrency: { expectedVersion: current.version } })
              if (failNext) throw new Error("business write failed")
              return input.amount
            },
            atomicBatch: { commands: "semantic", prepare },
          }) as never).definition
    }

    const service = createApprovalService({
      operations: [definition("standard"), definition("atomic-batch")],
      authorize: ({ action, operation }) => {
        if (action === "approve") operation.enforceAbac?.enforce("decide", {})
        return true
      },
      resolveIdentity: ({ identity, tenantId }) => (revoked.has(identity.actor.id) ? null : { request: request(identity.actor.id, tenantId), enforceAbac: abac ? enforcerFor(identity.actor.id) : null }),
    })
    const env = (userId: string, tenantId = "tenant-1"): OperationEnvironment => createOperationContext({
      persistence: harness.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, request: request(userId, tenantId),
      auditSinkFactory: harness.auditSinkFactory, clock: { now: () => new Date(Date.now() + offset) },
      ...(abac ? { enforceAbac: enforcerFor(userId) } : {}),
      idGenerator: () => `approval-contract-${++ids}`,
    })

    beforeAll(async () => { harness = await options.setup() })
    afterAll(async () => { await harness.close?.() })
    beforeEach(async () => {
      await harness.reset()
      await orders().insert({ id: "order-1", tenantId: "tenant-1", amount: 1, version: 1 })
      offset = 0
      failNext = false
      holdCapture = holdDecision = undefined
      revoked.clear()
      policyDenied.clear()
      abac = false
    })

    for (const kind of ["standard", "atomic-batch"] as const) {
      describe(`${kind} operation`, () => {
        const propose = (amount = 50) => service.propose(env("alice"), { operationKey: `contract.${kind}`, input: { orderId: "order-1", amount } })
        const decision = (view: ApprovalView) => ({ approvalId: view.id, inputDigest: view.inputDigest })
        const approve = (view: ApprovalView, user = "bob") => service.approve(env(user), decision(view))
        const apply = (view: ApprovalView, user = "carol") => service.apply(env(user), decision(view))
        const approved = async (amount = 50) => {
          const view = await propose(amount)
          await approve(view)
          if (amount > 100) await approve(view, "dave")
          return view
        }
        const status = async (view: ApprovalView) => (await service.get(env("bob"), { approvalId: view.id })).status

        it("holds the change, then applies it once with one audit chain", async () => {
          const view = await propose(150)
          expect((await approve(view)).status).toBe("pending")
          expect((await approve(view, "dave")).status).toBe("approved")
          expect(await order()).toMatchObject({ amount: 1, version: 1 })
          expect(await apply(view)).toMatchObject({ result: 150, approval: { status: "applied" } })
          expect(await order()).toMatchObject({ amount: 150, version: 2 })
          await expect(apply(view)).rejects.toThrow("is applied")
          const audit = await harness.audit()
          expect(audit.map((record) => record.action).sort()).toEqual(["approval.applied", "approval.approved", "approval.approved", "approval.proposed", "order.amount"])
          for (const record of audit) expect(typeof record.metadata === "string" ? JSON.parse(record.metadata) : record.metadata).toEqual({ approvalId: view.id, correlationId: view.id })
        })

        it("commits what the caller commits with the change once, and only with it", async () => {
          const view = await approved()
          const amounts: number[] = []
          // What a write handler adds to its environment: its idempotency receipt.
          const receipt = {
            name: "receipt",
            commit: async (_result: unknown, persistence: PersistenceProvider) => { amounts.push((await persistence.repository<ApprovalContractOrder, string>(APPROVAL_CONTRACT_ORDER).findById("order-1"))!.amount) },
          }
          const applier = { ...env("carol"), commitMarkers: [receipt] }
          await service.apply(applier, decision(view))
          expect((await order()).amount).toBe(50)
          // A batch commits its receipt as an item of the batch, so nothing calls `commit`.
          expect(amounts).toEqual(kind === "standard" && harness.persistence.capabilities.interactiveTransactions ? [50] : [])
        })

        it("applies under the proposer's and each approver's policies, never the applier's", async () => {
          abac = true
          const view = await approved()
          policyDenied.add("run:alice")
          await expect(apply(view)).rejects.toThrow("policy of alice")
          policyDenied.clear()
          policyDenied.add("decide:bob")
          await expect(apply(view)).rejects.toThrow("policy of bob")
          expect(await order()).toMatchObject({ amount: 1, version: 1 })
          policyDenied.clear()
          for (const action of ["run", "write", "decide"]) policyDenied.add(`${action}:carol`)
          await apply(view)
          expect((await order()).amount).toBe(50)
        })

        it("refuses a resolver with no policies when the applier has some", async () => {
          const view = await approved()
          const applier = { ...env("carol"), enforceAbac: enforcerFor("carol") }
          await expect(service.apply(applier, decision(view))).rejects.toThrow("Fix:")
          expect(await status(view)).toBe("approved")
          expect((await order()).amount).toBe(1)
        })

        it("leaves a failed write approved and re-appliable", async () => {
          const view = await approved()
          failNext = true
          await expect(apply(view)).rejects.toThrow()
          expect(await order()).toMatchObject({ amount: 1, version: 1 })
          expect(await status(view)).toBe("approved")
          expect((await harness.audit()).map((record) => record.action)).not.toContain("approval.applied")
          failNext = false
          await apply(view)
          expect((await order()).amount).toBe(50)
        })

        it("refuses a changed target, a changed payload, a lost right and an expired proposal", async () => {
          const changed = await approved()
          await orders().update("order-1", { amount: 7 }, { optimisticConcurrency: { expectedVersion: 1 } })
          await expect(apply(changed)).rejects.toThrow("target changed")
          const tampered = await approved()
          await harness.persistence.repository(APPROVAL_ENTITY).updateOneWhere!(Predicate.eq("id", tampered.id), { payload: "{\"amount\":999,\"orderId\":\"order-1\"}" } as never)
          await expect(apply(tampered)).rejects.toThrow("digest")
          const lost = await approved()
          revoked.add("bob")
          await expect(apply(lost)).rejects.toThrow("no longer")
          revoked.clear()
          offset = 60_000
          await expect(apply(lost)).rejects.toThrow("is expired")
          expect((await service.list(env("bob"), { status: "expired" })).rows).toHaveLength(3)
          expect(await order()).toMatchObject({ amount: 7, version: 2 })
        })

        it("closes on a rejection, lists by state and resource, and hides other tenants", async () => {
          const first = await propose()
          offset = 1
          const second = await propose(60)
          expect((await service.reject(env("bob"), { ...decision(second), reason: "wrong" })).status).toBe("rejected")
          await approve(first)
          const list = async (query = {}) => (await service.list(env("bob"), query)).rows.map((row) => row.id)
          expect(await list()).toEqual([second.id, first.id])
          expect(await list({ status: "approved", resourceType: "order", resourceId: "order-1" })).toEqual([first.id])
          expect((await service.get(env("bob"), { approvalId: second.id })).decisions).toMatchObject([{ decision: "reject", reason: "wrong" }])
          const foreign = env("mallory", "tenant-2")
          for (const call of [service.get, service.approve, service.apply, service.withdraw]) {
            await expect(call(foreign, decision(first))).rejects.toMatchObject({ code: "NOT_FOUND" })
          }
          expect((await service.list(foreign)).rows).toEqual([])
          await expect(approve(first)).rejects.toThrow()
          await expect(approve(first, "alice")).rejects.toThrow()
          await service.withdraw(env("alice"), { approvalId: first.id })
          await expect(apply(first)).rejects.toThrow("is withdrawn")
        })

        it("counts two concurrent final approvals and applies once under two concurrent applies", async () => {
          const view = await propose(150)
          // Both have read a proposal with no decision before either writes.
          if (options.interleaves) holdDecision = barrier(2)
          const approvals = await Promise.all([approve(view), approve(view, "dave")])
          holdDecision = undefined
          expect(approvals.map((result) => result.status).sort()).toEqual(["approved", "pending"])
          expect((await service.get(env("bob"), { approvalId: view.id })).decisions).toHaveLength(2)
          if (options.interleaves) holdCapture = barrier(2)
          const applies = await Promise.allSettled([apply(view), apply(view, "erin")])
          expect(applies.filter((result) => result.status === "fulfilled")).toHaveLength(1)
          expect(await order()).toMatchObject({ amount: 150, version: 2 })
          expect((await harness.audit()).filter((record) => record.action === "approval.applied")).toHaveLength(1)
        })

        it("does not count an approval that lost to a withdrawal", async () => {
          const view = await propose()
          let release = () => {}
          let reached = () => {}
          const read = new Promise<void>((resolve) => { reached = resolve })
          if (options.interleaves) {
            holdDecision = () => {
              reached()
              return new Promise<void>((resolve) => { release = resolve })
            }
          }
          const approval = approve(view).then(() => "approved", () => "refused")
          if (options.interleaves) await read
          holdDecision = undefined
          await service.withdraw(env("alice"), { approvalId: view.id })
          release()
          const outcome = await approval
          const { status: final, decisions } = await service.get(env("bob"), { approvalId: view.id })
          expect(final).toBe("withdrawn")
          expect(decisions).toHaveLength(outcome === "approved" ? 1 : 0)
          if (options.interleaves) expect(outcome).toBe("refused")
        })

        it("never applies over a concurrent direct change of the target", async () => {
          const view = await approved()
          let change: Promise<unknown> = Promise.resolve()
          let held = false
          if (options.interleaves) {
            holdCapture = async () => {
              if (held) return
              held = true
              change = orders().update("order-1", { amount: 7 }, { optimisticConcurrency: { expectedVersion: 1 } }).then(() => "changed", () => "refused")
              // A database that locks what was read keeps the change waiting until the apply ends.
              await Promise.race([change, new Promise((resolve) => setTimeout(resolve, 300))])
            }
          } else {
            change = orders().update("order-1", { amount: 7 }, { optimisticConcurrency: { expectedVersion: 1 } }).then(() => "changed", () => "refused")
          }
          const outcome = await apply(view).then(() => "applied", () => "refused")
          const changed = await change
          const final = await order()
          // Exactly one of the two writes took version 1.
          expect([outcome, changed]).toEqual(changed === "changed" ? ["refused", "changed"] : ["applied", "refused"])
          expect(final).toMatchObject({ amount: outcome === "applied" ? 50 : 7, version: 2 })
          expect(await status(view)).toBe(outcome === "applied" ? "applied" : "approved")
        })
      })
    }

    it("prunes only closed and expired proposals, with their decisions", async () => {
      const propose = () => service.propose(env("alice"), { operationKey: "contract.standard", input: { orderId: "order-1", amount: 50 } })
      const open = await propose()
      const closed = await propose()
      await service.reject(env("bob"), { approvalId: closed.id, inputDigest: closed.inputDigest })
      const prune = (inMs: number) => approvalRetentionPrune(harness.persistence, { olderThanMs: 1_000, now: () => Date.now() + inMs }).run(90)
      expect(await prune(0)).toEqual({ deleted: 0 })
      expect(await prune(5_000)).toEqual({ deleted: 1 })
      expect((await service.list(env("bob"))).rows.map((row) => row.id)).toEqual([open.id])
      expect(await prune(65_000)).toEqual({ deleted: 1 })
      expect((await service.list(env("bob"))).rows).toEqual([])
    })
  })
}
