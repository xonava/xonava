/*
 * The governance rows as management writes them: semantic atomic-batch commands, which every framework provider runs
 * all-or-nothing with the operation's audit record. The PostgreSQL and MySQL batch executors take the placement lock before
 * inserting a LEGAL_HOLD_ENTITY row.
 */
import { PersistenceError } from "../domain/errors"
import { encodeExecutionScopeId } from "../domain/executionScope"
import type { EntityDescriptor } from "../persistence/provider"
import type { LegalHold, LegalHoldTarget } from "./holds"
import type { GovernanceRequest } from "./requests"

const text = { type: "string" } as const
const optionalText = { type: "string", nullable: true } as const
const instant = { type: "datetime" } as const
const optionalInstant = { type: "datetime", nullable: true } as const

export const LEGAL_HOLD_ENTITY: EntityDescriptor<Record<string, unknown>> = {
  name: "xonavaLegalHold",
  primaryKey: "id",
  fields: {
    id: text, tenantId: text, scopeId: text, kind: text, targetType: optionalText, targetId: optionalText, reason: text, placedBy: text, placedAt: instant,
    releasedAt: optionalInstant, releasedBy: optionalText, releaseReason: optionalText,
  },
}

export const GOVERNANCE_REQUEST_ENTITY: EntityDescriptor<Record<string, unknown>> = {
  name: "xonavaGovernanceRequest",
  primaryKey: "id",
  fields: {
    id: text, tenantId: text, kind: text, subjectType: text, subjectId: text, state: text, revision: { type: "integer" }, reason: text, requestedBy: text,
    /** JSON text. */
    progress: text, createdAt: instant, updatedAt: instant, expiresAt: optionalInstant,
  },
}

type Row = Record<string, unknown>

export function legalHoldRow(hold: LegalHold): Row {
  const target = hold.target
  return {
    id: hold.id, tenantId: hold.tenantId, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: hold.tenantId }), kind: target.kind,
    targetType: target.kind === "entity" || target.kind === "resource" ? target.entity : target.kind === "subject" ? target.subjectType : null,
    targetId: target.kind === "resource" ? target.id : target.kind === "subject" ? target.subjectId : null,
    reason: hold.reason, placedBy: hold.placedBy, placedAt: hold.placedAt,
  }
}

export function legalHoldFromRow(row: Row): LegalHold {
  const kind = String(row.kind)
  const target: LegalHoldTarget = kind === "tenant" ? { kind } : kind === "entity" ? { kind, entity: String(row.targetType) }
    : kind === "resource" ? { kind, entity: String(row.targetType), id: String(row.targetId) }
    : kind === "subject" ? { kind, subjectType: String(row.targetType), subjectId: String(row.targetId) }
    : (() => { throw new PersistenceError("A stored legal hold has an unknown kind, so holds cannot be read") })()
  return Object.freeze({
    id: String(row.id), tenantId: String(row.tenantId), target: Object.freeze(target), reason: String(row.reason), placedBy: String(row.placedBy), placedAt: new Date(row.placedAt as Date),
    ...(row.releasedAt ? { releasedAt: new Date(row.releasedAt as Date), releasedBy: String(row.releasedBy), releaseReason: String(row.releaseReason) } : {}),
  })
}

export const governanceRequestRow = (request: GovernanceRequest): Row => ({ ...request, progress: JSON.stringify(request.progress) })

export function governanceRequestFromRow(row: Row): GovernanceRequest {
  return { ...row, progress: JSON.parse(String(row.progress)), createdAt: new Date(row.createdAt as Date), updatedAt: new Date(row.updatedAt as Date), expiresAt: row.expiresAt ? new Date(row.expiresAt as Date) : null } as unknown as GovernanceRequest
}
