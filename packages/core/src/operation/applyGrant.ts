import { ForbiddenError } from "../domain/errors"
import type { AtomicBatchCheckCommand } from "../persistence/atomicBatchCommands"
import type { PreparationOperationContext } from "./operationContext"

/**
 * The permission to run one operation that declares `approval`, for one approved proposal. It is issued only by the approval
 * service, is bound to the operation, tenant, input and proposal, and is consumed by the first run that presents it. A copy, a
 * spread, a deserialized value or a cast is not the issued object and is refused.
 */
export interface ApplyGrant {
  readonly approvalId: string
  readonly operationKey: string
  readonly tenantId: string
  readonly inputDigest: string
  /** Runs inside the operation, before its hooks and execution: the target-version comparison. */
  readonly precondition: (operation: PreparationOperationContext) => Promise<void>
  /** Check commands an atomic batch runs before the business commands: the same comparison, inside the batch. */
  readonly guard: readonly AtomicBatchCheckCommand[]
}

const issued = new WeakSet<object>()

/** Internal to the approval module: deliberately not exported from any package entry point. */
export function issueApplyGrant(grant: ApplyGrant): ApplyGrant {
  const issuedGrant = Object.freeze({ ...grant })
  issued.add(issuedGrant)
  return issuedGrant
}

export function consumeApplyGrant(grant: unknown, expected: { readonly operationKey: string; readonly tenantId: string | undefined; readonly inputDigest: () => string }): ApplyGrant {
  const candidate = grant as ApplyGrant | undefined
  if (typeof grant !== "object" || grant === null || !issued.has(grant) || candidate!.operationKey !== expected.operationKey || candidate!.tenantId !== expected.tenantId || candidate!.inputDigest !== expected.inputDigest()) {
    throw new ForbiddenError(`Operation ${expected.operationKey} requires approval and cannot run directly. Fix: propose it with the approval service, have it approved, then apply it.`)
  }
  issued.delete(grant)
  return candidate!
}

const serviceDefinitions = new WeakSet<object>()

/** Internal to the approval module: the approval service's own operations, which write the approval records. */
export function markApprovalServiceDefinition(definition: object): void {
  serviceDefinitions.add(definition)
}

export function isApprovalServiceDefinition(definition: object): boolean {
  return serviceDefinitions.has(definition)
}

/** The audit records of one proposal share its id as correlation id: the service's steps and the applied operation's own. */
export function approvalAuditMetadata(definition: object, grant: ApplyGrant | undefined, resourceId: string): { metadata?: Record<string, unknown> } {
  const approvalId = grant?.approvalId ?? (serviceDefinitions.has(definition) ? resourceId : undefined)
  return approvalId === undefined ? {} : { metadata: { approvalId, correlationId: approvalId } }
}
