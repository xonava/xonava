import type { ExecutionIdentity } from "../domain/principal"
import { Predicate, type PredicateNode } from "../domain/predicate"
import { insertCommand, updateCommand, type AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { EntityDescriptor, FieldDescriptor, PersistenceProvider, UnversionedEntityDescriptor } from "../persistence/provider"
import { ConflictError } from "../domain/errors"
import { protectApprovalEntity } from "../operation/approvalEntities"

export const APPROVAL_NAMESPACE = "xonava.approval"
export const APPROVAL_STATUSES = ["pending", "approved", "rejected", "withdrawn", "expired", "applied"] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

/** One stored proposal. `status` is never stored as `expired`: a pending or approved row past `expiresAtMs` is expired. */
export interface ApprovalRecord {
  readonly id: string
  readonly tenantId: string
  readonly operationKey: string
  readonly definitionVersion: number
  readonly status: Exclude<ApprovalStatus, "expired">
  /** Raised by every change of the row; each change is conditional on the value read. */
  readonly revision: number
  /** The validated input as canonical JSON, sealed when the service has field encryption. */
  readonly payload: string
  /** SHA-256 of the canonical JSON; with field encryption, a keyed hash of it. */
  readonly inputDigest: string
  readonly proposerId: string
  readonly proposerAuthority: string
  readonly resourceType: string
  readonly resourceId: string
  /** The target version as JSON (a number or a string). */
  readonly resourceVersion: string
  readonly requiredApprovals: number
  readonly createdAtMs: number
  readonly expiresAtMs: number
  readonly closedAtMs: number | null
}

export interface ApprovalDecisionRecord {
  readonly id: string
  readonly tenantId: string
  readonly approvalId: string
  readonly approverId: string
  /** The approver's identity (actor and subject) as JSON. */
  readonly approver: string
  readonly decision: "approve" | "reject"
  /** The digest the approver said they reviewed. */
  readonly inputDigest: string
  readonly reason: string | null
  readonly decidedAtMs: number
}

const text: FieldDescriptor = { type: "string" }
const nullableText: FieldDescriptor = { type: "string", nullable: true }
const integer: FieldDescriptor = { type: "integer" }
const nullableInteger: FieldDescriptor = { type: "integer", nullable: true }

export const APPROVAL_ENTITY: UnversionedEntityDescriptor<ApprovalRecord> = Object.freeze({
  name: "approvals", namespace: APPROVAL_NAMESPACE, primaryKey: "id", tenantField: "tenantId",
  fields: Object.freeze({
    id: text, tenantId: text, operationKey: text, definitionVersion: integer, status: text, revision: integer, payload: text, inputDigest: text,
    proposerId: text, proposerAuthority: text, resourceType: text, resourceId: text, resourceVersion: text, requiredApprovals: integer,
    createdAtMs: integer, expiresAtMs: integer, closedAtMs: nullableInteger,
  }),
})

export const APPROVAL_DECISION_ENTITY: UnversionedEntityDescriptor<ApprovalDecisionRecord> = Object.freeze({
  name: "approval_decisions", namespace: APPROVAL_NAMESPACE, primaryKey: "id", tenantField: "tenantId",
  fields: Object.freeze({
    id: text, tenantId: text, approvalId: text, approverId: text, approver: text, decision: text, inputDigest: text,
    reason: nullableText, decidedAtMs: integer,
  }),
})

// Only the approval service writes these rows: an operation that could would forge an approval.
protectApprovalEntity(APPROVAL_ENTITY, "framework")
protectApprovalEntity(APPROVAL_DECISION_ENTITY, "framework")

export const APPROVAL_WRITABLE_FIELDS: ReadonlySet<string> = Object.freeze(new Set([...Object.keys(APPROVAL_ENTITY.fields), ...Object.keys(APPROVAL_DECISION_ENTITY.fields)]))

export type ApprovalWrite =
  | { readonly kind: "propose"; readonly record: ApprovalRecord }
  | { readonly kind: "decide"; readonly decision: ApprovalDecisionRecord }
  | {
      /** A compare-and-set: applies only to the row as it was read. */
      readonly kind: "transition"
      readonly read: ApprovalRecord
      readonly status: ApprovalRecord["status"]
      readonly closedAtMs: number | null
      /** When set, the row must also not have expired at this instant. */
      readonly unexpiredAtMs?: number
    }

export const APPROVAL_CONTENTION = "approval-contention"

function transition(write: Extract<ApprovalWrite, { kind: "transition" }>): { filter: PredicateNode; values: Partial<ApprovalRecord> } {
  const { read } = write
  return {
    filter: Predicate.and(
      Predicate.eq("tenantId", read.tenantId), Predicate.eq("revision", read.revision), Predicate.eq("status", read.status),
      ...(write.unexpiredAtMs === undefined ? [] : [Predicate.gt("expiresAtMs", write.unexpiredAtMs)]),
    ),
    values: { status: write.status, revision: read.revision + 1, closedAtMs: write.closedAtMs },
  }
}

/** The writes as semantic commands, for a run that commits as one atomic batch. */
export function approvalCommands(writes: readonly ApprovalWrite[]): AtomicBatchCommand[] {
  return writes.map((write): AtomicBatchCommand => {
    if (write.kind === "propose") return insertCommand({ entity: APPROVAL_ENTITY, values: { ...write.record } })
    if (write.kind === "decide") return insertCommand({ entity: APPROVAL_DECISION_ENTITY, values: { ...write.decision } })
    const { filter, values } = transition(write)
    return updateCommand({ entity: APPROVAL_ENTITY, id: write.read.id, values: { ...values }, condition: filter })
  })
}

/** The same writes on a transaction. A transition that matches no row throws, so the transaction rolls back. */
export async function writeApprovals(persistence: PersistenceProvider, writes: readonly ApprovalWrite[]): Promise<void> {
  for (const write of writes) {
    if (write.kind === "propose") await persistence.repository<ApprovalRecord, string>(APPROVAL_ENTITY).insert({ ...write.record })
    else if (write.kind === "decide") await persistence.repository<ApprovalDecisionRecord, string>(APPROVAL_DECISION_ENTITY).insert({ ...write.decision })
    else {
      const { filter, values } = transition(write)
      const repository = persistence.repository<ApprovalRecord, string>(APPROVAL_ENTITY) as { updateOneWhere?: (filter: PredicateNode, data: Partial<ApprovalRecord>) => Promise<{ updatedCount: number }> }
      const { updatedCount } = await repository.updateOneWhere!(Predicate.and(Predicate.eq("id", write.read.id), filter), values)
      if (updatedCount !== 1) throw new ConflictError("The proposal changed while it was being decided. Fix: read it again and retry.", { reason: APPROVAL_CONTENTION })
    }
  }
}

export interface StoredApprover { readonly actor: ExecutionIdentity["actor"]; readonly subject: ExecutionIdentity["subject"] }
