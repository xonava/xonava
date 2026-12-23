import { ConflictError, NotFoundError, ValidationError } from "../domain/errors"

/** What a legal hold covers, inside one tenant. */
export type LegalHoldTarget =
  | { readonly kind: "tenant" }
  | { readonly kind: "entity"; readonly entity: string }
  | { readonly kind: "resource"; readonly entity: string; readonly id: string }
  | { readonly kind: "subject"; readonly subjectType: string; readonly subjectId: string }

export interface LegalHold {
  readonly id: string
  readonly tenantId: string
  readonly target: LegalHoldTarget
  readonly reason: string
  readonly placedBy: string
  readonly placedAt: Date
  readonly releasedAt?: Date
  readonly releasedBy?: string
  readonly releaseReason?: string
}

export interface LegalHoldRelease {
  readonly tenantId: string
  readonly id: string
  readonly releasedBy: string
  readonly releaseReason: string
  readonly releasedAt: Date
}

export const MAX_ACTIVE_HOLDS = 500
export const MAX_HOLD_REASON = 1000

/**
 * Holds as the database keeps them. `place` must not return before every delete that was running when it was called has
 * committed or rolled back, so a hold either blocks a delete or the delete was already committed.
 */
export interface LegalHoldStore {
  place(hold: LegalHold): Promise<void>
  /** Marks an active hold released; `undefined` when the tenant has no active hold with that id. */
  release(release: LegalHoldRelease): Promise<LegalHold | undefined>
  /** Every active hold of the tenant. A store that cannot answer must reject: nothing is deleted on a guess. */
  active(tenantId: string): Promise<readonly LegalHold[]>
  /**
   * Runs `work` with the tenant's active holds while no new hold can finish being placed, for writes that no delete guard covers
   * (anonymizing updates). `work` must not read the holds table again. D1 has no interactive transactions: there a hold placed
   * during `work` does not wait for it.
   */
  shield<T>(tenantId: string, work: (active: readonly LegalHold[]) => Promise<T>): Promise<T>
}

export class LegalHoldError extends ConflictError {
  constructor(entity: string) {
    super(`A legal hold covers data of ${entity}, so it cannot be deleted or erased. Fix: release the hold first.`, { legalHold: true })
  }
}

/** A row as holds see it. `subject` is absent for an entity without one. */
export interface HoldSubjectRef { readonly entity: string; readonly id?: string; readonly subject?: { readonly type: string; readonly id: string } }

export function holdCovers(target: LegalHoldTarget, row: HoldSubjectRef): boolean {
  switch (target.kind) {
    case "tenant": return true
    case "entity": return target.entity === row.entity
    case "resource": return target.entity === row.entity && (row.id === undefined || target.id === row.id)
    case "subject": return row.subject !== undefined && row.subject.type === target.subjectType && row.subject.id === target.subjectId
  }
}

function text(value: unknown, what: string, max = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) throw new ValidationError(`${what} must be 1 to ${max} characters`)
  return value
}

export function validateHoldTarget(target: unknown): LegalHoldTarget {
  const given = (typeof target === "object" && target !== null ? target : {}) as Record<string, unknown>
  switch (given.kind) {
    case "tenant": return Object.freeze({ kind: "tenant" })
    case "entity": return Object.freeze({ kind: "entity", entity: text(given.entity, "Hold entity") })
    case "resource": return Object.freeze({ kind: "resource", entity: text(given.entity, "Hold entity"), id: text(given.id, "Hold resource id") })
    case "subject": return Object.freeze({ kind: "subject", subjectType: text(given.subjectType, "Hold subject type", 64), subjectId: text(given.subjectId, "Hold subject id") })
    default: throw new ValidationError("Hold target kind must be tenant, entity, resource or subject")
  }
}

export interface PlaceHoldInput { readonly tenantId: string; readonly target: LegalHoldTarget; readonly reason: string; readonly actorId: string }
export interface ReleaseHoldInput { readonly tenantId: string; readonly id: string; readonly reason: string; readonly actorId: string }

export interface LegalHolds {
  place(input: PlaceHoldInput): Promise<LegalHold>
  release(input: ReleaseHoldInput): Promise<LegalHold>
  active(tenantId: string): Promise<readonly LegalHold[]>
}

export function createLegalHolds(store: LegalHoldStore, options: { readonly now?: () => Date; readonly newId?: () => string } = {}): LegalHolds {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID())
  return Object.freeze({
    async place(input: PlaceHoldInput) {
      const tenantId = text(input.tenantId, "Hold tenant")
      if ((await store.active(tenantId)).length >= MAX_ACTIVE_HOLDS) throw new ValidationError(`A tenant can have at most ${MAX_ACTIVE_HOLDS} active holds`)
      const hold: LegalHold = Object.freeze({ id: newId(), tenantId, target: validateHoldTarget(input.target), reason: text(input.reason, "Hold reason", MAX_HOLD_REASON), placedBy: text(input.actorId, "Hold actor"), placedAt: now() })
      await store.place(hold)
      return hold
    },
    async release(input: ReleaseHoldInput) {
      const released = await store.release({ tenantId: text(input.tenantId, "Hold tenant"), id: text(input.id, "Hold id"), releaseReason: text(input.reason, "Release reason", MAX_HOLD_REASON), releasedBy: text(input.actorId, "Hold actor"), releasedAt: now() })
      if (released === undefined) throw new NotFoundError("Active legal hold not found")
      return released
    },
    active: (tenantId: string) => store.active(text(tenantId, "Hold tenant")),
  })
}

/** The name holds use for an entity: `namespace:name`, or the name alone. */
export function governanceEntityKey(entity: { readonly name: string; readonly namespace?: string }): string {
  return entity.namespace ? `${entity.namespace}:${entity.name}` : entity.name
}
