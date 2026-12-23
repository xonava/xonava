// Compiled source of the code blocks in docs/guides/approvals.md. approvalsGuide.test.ts runs it and compares the blocks.
import { createApprovalHandlers } from "@xonava/adapters/http"
import type { ApprovalHandlerOptions } from "@xonava/adapters/http"
import { DrizzleEntityRegistry, registerPgApprovalEntities } from "@xonava/adapters/drizzle-pg"
import { approvalRetentionPrune, createApprovalService, type ApprovalServiceOptions, type ResolvedApprovalIdentity } from "@xonava/core/approval"
import type { createAbacAuthorizer, RequestContext } from "@xonava/core/domain"
import { createOperation, type OperationEnvironment } from "@xonava/core/operation"
import { updateCommand, checkCommand, type PersistenceProvider, type VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

type AbacAuthorizer = ReturnType<typeof createAbacAuthorizer>
interface Account { id: string; tenantId: string; creditLimit: number; version: number }
export const ACCOUNT: VersionedEntityDescriptor<Account> = {
  name: "accounts", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, creditLimit: { type: "integer" }, version: { type: "integer" } },
}
type SetLimit = { accountId: string; creditLimit: number }
const setLimitInput = {
  parse(value: unknown): SetLimit {
    const input = value as SetLimit
    if (typeof input?.accountId !== "string" || !Number.isSafeInteger(input.creditLimit) || input.creditLimit < 0) throw new Error("Invalid input")
    return { accountId: input.accountId, creditLimit: input.creditLimit }
  },
  async parseAsync(value: unknown) { return this.parse(value) },
}

// --8<-- operation
export const setCreditLimit = createOperation<SetLimit, { creditLimit: number }>({
  key: "accounts.setCreditLimit",
  kind: "mutation",
  idempotency: { mode: "required" },
  atomicity: { kind: "standard", mode: "required" },
  authorization: {
    authorize: async ({ operation }) => ({
      allowed: true,
      plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["creditLimit"]) }),
    }),
  },
  audit: { action: "account.limit", resourceType: "account", auditGuarantee: "atomic", resolveResourceId: ({ input }) => input.accountId, extractNewValue: ({ input }) => ({ ...input }) },
  approval: {
    input: setLimitInput,
    definitionVersion: 1,
    expiresInMs: 7 * 24 * 60 * 60_000,
    requiredApprovals: ({ input }) => (input.creditLimit > 100_000 ? 2 : 1),
    // Read when proposing and again when applying. A different version refuses the apply.
    capture: async ({ input, operation }) => {
      const account = (await operation.persistence.repository<Account, string>(ACCOUNT).findById(input.accountId))!
      return { resourceType: "account", resourceId: account.id, version: account.version }
    },
    // Needed where the change commits as one atomic batch (D1): the batch itself compares the version.
    batchGuard: ({ target }) => [checkCommand({ entity: ACCOUNT, id: target.resourceId, expectedVersion: target.version as number })],
  },
  execute: async ({ operation, input }) => {
    const accounts = operation.persistence.repository<Account, string>(ACCOUNT)
    const account = (await accounts.findById(input.accountId))!
    await accounts.update(account.id, { creditLimit: input.creditLimit }, { optimisticConcurrency: { expectedVersion: account.version } })
    return { creditLimit: input.creditLimit }
  },
  atomicBatch: {
    commands: "semantic",
    prepare: ({ input }) => ({ commands: [updateCommand({ entity: ACCOUNT, id: input.accountId, values: { creditLimit: input.creditLimit } })], result: { creditLimit: input.creditLimit } }),
  },
}).definition
// --8<-- end

/** What `resolveIdentity` answers where the application has attribute policies. */
export function resolvedWithPolicies(request: RequestContext, authorizer: AbacAuthorizer): ResolvedApprovalIdentity {
  return {
  request,
  enforceAbac: { enforce: (action, record, changedFields) => authorizer.assertWrite({ action, record, ...(changedFields ? { changedFields } : {}) }) },
}
}

export function createService(resolveIdentity: ApprovalServiceOptions["resolveIdentity"], mayDecide: (userId: string) => boolean) {
  // --8<-- service
  const approvals = createApprovalService({
    operations: [setCreditLimit],
    // One question per action: propose, approve, reject, withdraw, apply or read.
    authorize: ({ action, operation }) => (action === "approve" || action === "reject" ? mayDecide(operation.request!.identity.actor.id) : true),
    // The stored identity as it is now: { request, enforceAbac, authorizationFactRevalidator? }, or null when it has no
    // rights left. `enforceAbac: null` says the application uses no attribute policies; leaving it out is refused.
    resolveIdentity,
  })
  // --8<-- end
  return approvals
}

export async function raiseLimit(approvals: ReturnType<typeof createService>, env: (userId: string) => OperationEnvironment) {
  // --8<-- lifecycle
  const proposal = await approvals.propose(env("alice"), { operationKey: "accounts.setCreditLimit", input: { accountId: "acct-1", creditLimit: 250_000 } })
  const reviewed = { approvalId: proposal.id, inputDigest: proposal.inputDigest }
  await approvals.approve(env("bob"), reviewed)
  await approvals.approve(env("carol"), { ...reviewed, reason: "Limit agreed with finance" })
  const applied = await approvals.apply(env("alice"), reviewed)
  // --8<-- end
  return { proposal, applied }
}

export function register() {
  // --8<-- register
  const registry = registerPgApprovalEntities(new DrizzleEntityRegistry())
  // --8<-- end
  return registry
}

export function handlers(options: ApprovalHandlerOptions) {
  // --8<-- http
  const { propose, approve, reject, withdraw, apply, get, list } = createApprovalHandlers(options)
  // --8<-- end
  return { propose, approve, reject, withdraw, apply, get, list }
}

export function retention(persistence: PersistenceProvider) {
  // --8<-- prune
  const prune = approvalRetentionPrune(persistence, { olderThanMs: 90 * 24 * 60 * 60_000 })
  // --8<-- end
  return prune
}
