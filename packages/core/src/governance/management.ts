/*
 * Management of holds and subject requests. Every method is a composed operation with a fixed key, so it passes the framework
 * pipeline: tenant and actor come from the RequestContext, API-key scopes apply, and the written row commits together with its
 * audit record or not at all.
 */
import { resolveNumberSetting } from "../domain/settings"
import { ConfigurationError, ForbiddenError, NotFoundError, RetryablePersistenceError, ValidationError } from "../domain/errors"
import { Predicate } from "../domain/predicate"
import type { RequestContext } from "../domain/requestContext"
import type { OperationDefinition } from "../operation/operationDefinition"
import { runComposedOperation } from "../operation/operationPipeline"
import type { OperationEnvironment } from "../operation/operationRunContext"
import { insertCommand, updateCommand, type AtomicBatchCommand, type SemanticAtomicBatchProvider } from "../persistence/atomicBatchCommands"
import { emptyErasureProgress } from "./erasure"
import type { ExportProgress } from "./export"
import { newLegalHold, releaseFields, type LegalHold, type LegalHoldStore, type LegalHoldTarget } from "./holds"
import type { GovernanceRequest, GovernanceRequestKind, GovernanceRequestStore } from "./requests"
import { GOVERNANCE_REQUEST_ENTITY, governanceRequestRow, LEGAL_HOLD_ENTITY, legalHoldRow } from "./store"

export const GOVERNANCE_ACTIONS = ["governance.hold.place", "governance.hold.release", "governance.hold.read", "governance.export", "governance.export.full", "governance.erase"] as const
export type GovernanceAction = (typeof GOVERNANCE_ACTIONS)[number]

/** The operation key of a management action, as an API key's `operation:` scope names it. */
export const governanceOperationKey = (action: GovernanceAction): string => `xonava.${action}`

export interface GovernanceAuthorizationRequest {
  readonly action: GovernanceAction
  readonly request: RequestContext
}

export interface GovernanceManagementOptions {
  /** A provider with semantic atomic batches whose registry holds the governance entities and whose audit table is set. */
  readonly provider: SemanticAtomicBatchProvider
  readonly holds: LegalHoldStore
  readonly requests: GovernanceRequestStore
  /** Everything an operation needs except persistence and the request: clock, ids, telemetry, audit settings. */
  readonly environment: Omit<OperationEnvironment, "persistence" | "request" | "requireMutationPlan" | "strictEffectTyping">
  /** The application's decision for every management action. Only `true` admits; there is no default. */
  readonly authorize: (request: GovernanceAuthorizationRequest) => boolean | Promise<boolean>
  /** How long an export's objects live. Default 7 days. */
  readonly exportTtlMs?: number
  readonly newId?: () => string
}

export interface SubjectRequestInput {
  readonly subjectType: string
  readonly subjectId: string
  readonly reason: string
}

const DEFAULT_EXPORT_TTL_MS = 7 * 86_400_000
const MAX_EXPORT_TTL_MS = 30 * 86_400_000
const ATTEMPTS = 3

function required(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 1_000) throw new ValidationError(`${what} is required (at most 1000 characters)`)
  return value
}

function tenantOf(request: RequestContext): string {
  if (request.scope.kind !== "tenant") throw new ForbiddenError("Data governance is managed inside one tenant. Fix: call it from a tenant scope.")
  return request.scope.tenantId
}

export function createGovernanceManagement(options: GovernanceManagementOptions) {
  if (typeof options.authorize !== "function") throw new ConfigurationError("createGovernanceManagement requires an authorize function. Fix: pass one; management actions have no default access.")
  const { provider, environment } = options
  const clock = environment.services.clock
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID())

  async function allow(request: RequestContext, action: GovernanceAction): Promise<{ allowed: true }> {
    if ((await options.authorize({ action, request })) !== true) throw new ForbiddenError(`Not allowed: ${action}`)
    return { allowed: true }
  }

  const operation = (request: RequestContext) => ({ ...environment, persistence: provider, request, strictEffectTyping: true })

  async function write<T extends { readonly id: string }>(request: RequestContext, action: GovernanceAction, resourceType: string, audited: (result: T) => Record<string, unknown>, prepare: () => Promise<{ commands: readonly AtomicBatchCommand[]; result: T }>): Promise<T> {
    const once = newId()
    const definition: OperationDefinition<object, T> = {
      key: governanceOperationKey(action),
      kind: "mutation",
      idempotency: { mode: "derived", key: () => once },
      atomicity: { kind: "atomic-batch" },
      commands: "semantic",
      authorization: { authorize: () => allow(request, action) },
      audit: {
        action: action, resourceType, auditGuarantee: "atomic",
        resolveResourceId: ({ result }) => result.id,
        extractNewValue: ({ result }) => audited(result),
      },
      prepare,
    }
    // A placement waits for the deletes already running, and can be picked as a deadlock victim: nothing was written then.
    for (let attempt = 1; ; attempt++) {
      try {
        return await runComposedOperation({ operation: { ...operation(request), requireMutationPlan: false }, definition, input: {} })
      } catch (error) {
        if (!(error instanceof RetryablePersistenceError) || attempt >= ATTEMPTS) throw error
      }
    }
  }

  function read<T>(request: RequestContext, action: GovernanceAction, execute: () => Promise<T>): Promise<T> {
    const definition: OperationDefinition<object, T> = {
      key: governanceOperationKey(action),
      kind: "read",
      exposure: "protected",
      authorization: { authorize: () => allow(request, action) },
      execute,
    }
    return runComposedOperation({ operation: { ...operation(request), requireMutationPlan: true }, definition, input: {} })
  }

  function open(kind: GovernanceRequestKind, action: GovernanceAction, request: RequestContext, input: SubjectRequestInput, progress: object, ttlMs?: number): Promise<GovernanceRequest> {
    const tenantId = tenantOf(request)
    // The subject id stays out of the audit record: it may be personal data, and the request row names it.
    return write<GovernanceRequest>(request, action, "governance-request", (row) => ({ kind, subjectType: row.subjectType, reason: row.reason }), async () => {
      const at = clock.now()
      const row: GovernanceRequest = {
        id: newId(), tenantId, kind, subjectType: required(input.subjectType, "Subject type"), subjectId: required(input.subjectId, "Subject id"),
        state: "requested", revision: 1, reason: required(input.reason, "Reason"), requestedBy: request.identity.actor.id, progress: progress as Record<string, unknown>,
        createdAt: at, updatedAt: at, expiresAt: ttlMs === undefined ? null : new Date(at.getTime() + ttlMs),
      }
      return { commands: [insertCommand({ entity: GOVERNANCE_REQUEST_ENTITY, values: governanceRequestRow(row) })], result: row }
    })
  }

  const exportTtlMs = resolveNumberSetting("Governance exportTtlMs", { default: DEFAULT_EXPORT_TTL_MS, min: 1, max: MAX_EXPORT_TTL_MS }, options.exportTtlMs)
  const holdAudit = (hold: LegalHold) => ({ kind: hold.target.kind, reason: hold.releaseReason ?? hold.reason })

  return Object.freeze({
    async placeHold(request: RequestContext, input: { readonly target: LegalHoldTarget; readonly reason: string }): Promise<LegalHold> {
      const tenantId = tenantOf(request)
      return write<LegalHold>(request, "governance.hold.place", "legal-hold", holdAudit, async () => {
        const hold = newLegalHold({ tenantId, actorId: request.identity.actor.id, target: input.target, reason: input.reason }, (await options.holds.active(tenantId)).length, { id: newId(), at: clock.now() })
        return { commands: [insertCommand({ entity: LEGAL_HOLD_ENTITY, values: legalHoldRow(hold) })], result: hold }
      })
    },
    async releaseHold(request: RequestContext, input: { readonly id: string; readonly reason: string }): Promise<LegalHold> {
      const tenantId = tenantOf(request)
      return write<LegalHold>(request, "governance.hold.release", "legal-hold", holdAudit, async () => {
        const found = (await options.holds.active(tenantId)).find((hold) => hold.id === input.id)
        if (found === undefined) throw new NotFoundError("Active legal hold not found")
        const released = releaseFields({ id: found.id, reason: input.reason, actorId: request.identity.actor.id }, clock.now())
        return {
          commands: [updateCommand({ entity: LEGAL_HOLD_ENTITY, id: found.id, values: released, condition: Predicate.and(Predicate.eq("tenantId", tenantId), Predicate.isNull("releasedAt")) })],
          result: Object.freeze({ ...found, ...released }),
        }
      })
    },
    async listHolds(request: RequestContext): Promise<readonly LegalHold[]> {
      const tenantId = tenantOf(request)
      return read(request, "governance.hold.read", () => options.holds.active(tenantId))
    },
    async requestExport(request: RequestContext, input: SubjectRequestInput & { readonly full?: boolean }): Promise<GovernanceRequest> {
      const full = input.full === true
      const progress: ExportProgress = { step: 0, full, parts: [] }
      return open("export", full ? "governance.export.full" : "governance.export", request, input, progress, exportTtlMs)
    },
    async requestErasure(request: RequestContext, input: SubjectRequestInput): Promise<GovernanceRequest> {
      return open("erasure", "governance.erase", request, input, emptyErasureProgress())
    },
    async getRequest(request: RequestContext, id: string): Promise<GovernanceRequest> {
      const found = await options.requests.get(tenantOf(request), required(id, "Request id"))
      if (found === undefined) throw new NotFoundError("Request not found")
      const exporting = (found.progress as { full?: boolean }).full === true ? "governance.export.full" : "governance.export"
      return read(request, found.kind === "erasure" ? "governance.erase" : exporting, async () => found)
    },
  })
}

export type GovernanceManagement = ReturnType<typeof createGovernanceManagement>
