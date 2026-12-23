import { ForbiddenError, NotFoundError, ValidationError } from "../domain"
import { emptyErasureProgress } from "./erasure"
import type { ExportProgress } from "./export"
import { createLegalHolds, type LegalHold, type LegalHoldStore, type LegalHoldTarget } from "./holds"
import type { GovernanceRequest, GovernanceRequestKind, GovernanceRequestStore } from "./requests"

export const GOVERNANCE_ACTIONS = ["governance.hold.place", "governance.hold.release", "governance.hold.read", "governance.export", "governance.export.full", "governance.erase"] as const
export type GovernanceAction = (typeof GOVERNANCE_ACTIONS)[number]

/** Who is calling, as the host's authentication established it: never taken from the request body. */
export interface GovernanceCaller {
  readonly tenantId: string
  readonly actorId: string
}

export interface GovernanceAuditEntry {
  readonly action: GovernanceAction
  readonly tenantId: string
  readonly actorId: string
  readonly resourceId: string
  readonly reason: string
}

export interface GovernanceManagementOptions {
  readonly holds: LegalHoldStore
  readonly requests: GovernanceRequestStore
  /** Must return exactly `true` to allow. */
  authorize(action: GovernanceAction, caller: GovernanceCaller): boolean | Promise<boolean>
  audit(entry: GovernanceAuditEntry): Promise<void>
  /** How long an export's objects live. Default 7 days. */
  readonly exportTtlMs?: number
  readonly now?: () => Date
  readonly newId?: () => string
}

export interface SubjectRequestInput {
  readonly subjectType: string
  readonly subjectId: string
  readonly reason: string
}

const DEFAULT_EXPORT_TTL_MS = 7 * 86_400_000

function required(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 1_000) throw new ValidationError(`${what} is required (at most 1000 characters)`)
  return value
}

export function createGovernanceManagement(options: GovernanceManagementOptions) {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID())
  const holds = createLegalHolds(options.holds, { now, newId })

  async function allow(action: GovernanceAction, caller: GovernanceCaller): Promise<void> {
    required(caller.tenantId, "Tenant")
    required(caller.actorId, "Actor")
    if ((await options.authorize(action, caller)) !== true) throw new ForbiddenError(`Not allowed: ${action}`)
  }

  async function open(kind: GovernanceRequestKind, action: GovernanceAction, caller: GovernanceCaller, input: SubjectRequestInput, progress: object, expiresAt: Date | null): Promise<GovernanceRequest> {
    await allow(action, caller)
    const at = now()
    const request: GovernanceRequest = {
      id: newId(), tenantId: caller.tenantId, kind, subjectType: required(input.subjectType, "Subject type"), subjectId: required(input.subjectId, "Subject id"),
      state: "requested", revision: 1, reason: required(input.reason, "Reason"), requestedBy: caller.actorId, progress: progress as Record<string, unknown>,
      createdAt: at, updatedAt: at, expiresAt,
    }
    // Audit first: a request that cannot be recorded is not made.
    await options.audit({ action, tenantId: caller.tenantId, actorId: caller.actorId, resourceId: request.id, reason: request.reason })
    await options.requests.insert(request)
    return request
  }

  return Object.freeze({
    async placeHold(caller: GovernanceCaller, input: { readonly target: LegalHoldTarget; readonly reason: string }): Promise<LegalHold> {
      await allow("governance.hold.place", caller)
      const hold = await holds.place({ tenantId: caller.tenantId, actorId: caller.actorId, target: input.target, reason: input.reason })
      await options.audit({ action: "governance.hold.place", tenantId: caller.tenantId, actorId: caller.actorId, resourceId: hold.id, reason: hold.reason })
      return hold
    },
    async releaseHold(caller: GovernanceCaller, input: { readonly id: string; readonly reason: string }): Promise<LegalHold> {
      await allow("governance.hold.release", caller)
      // Audit first: a release removes protection, so it must not happen unrecorded.
      await options.audit({ action: "governance.hold.release", tenantId: caller.tenantId, actorId: caller.actorId, resourceId: required(input.id, "Hold id"), reason: required(input.reason, "Reason") })
      return holds.release({ tenantId: caller.tenantId, actorId: caller.actorId, id: input.id, reason: input.reason })
    },
    async listHolds(caller: GovernanceCaller): Promise<readonly LegalHold[]> {
      await allow("governance.hold.read", caller)
      return holds.active(caller.tenantId)
    },
    async requestExport(caller: GovernanceCaller, input: SubjectRequestInput & { readonly full?: boolean }): Promise<GovernanceRequest> {
      const full = input.full === true
      const progress: ExportProgress = { step: 0, full, parts: [] }
      return open("export", full ? "governance.export.full" : "governance.export", caller, input, progress, new Date(now().getTime() + (options.exportTtlMs ?? DEFAULT_EXPORT_TTL_MS)))
    },
    async requestErasure(caller: GovernanceCaller, input: SubjectRequestInput): Promise<GovernanceRequest> {
      return open("erasure", "governance.erase", caller, input, emptyErasureProgress(), null)
    },
    async getRequest(caller: GovernanceCaller, id: string): Promise<GovernanceRequest> {
      const request = await options.requests.get(required(caller.tenantId, "Tenant"), required(id, "Request id"))
      if (request === undefined) throw new NotFoundError("Request not found")
      await allow(request.kind === "erasure" ? "governance.erase" : "governance.export", caller)
      return request
    },
  })
}

export type GovernanceManagement = ReturnType<typeof createGovernanceManagement>
