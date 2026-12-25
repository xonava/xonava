import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from "../domain/errors"
import { Predicate, type PredicateNode } from "../domain/predicate"
import type { EntityDescriptor, PersistenceProvider } from "../persistence/provider"
import type { EntityGovernance, PersonalFieldAction } from "./declaration"
import { governanceEntityKey, holdCovers, LegalHoldError, type LegalHold, type LegalHoldStore } from "./holds"

/** One governed entity as the runners use it. */
export interface GovernedEntity {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows of any entity
  readonly entity: EntityDescriptor<any>
}

export type Row = Record<string, unknown>

/** Provider of one tenant's rows. It must be scoped to that tenant: the runners add no tenant predicate of their own. */
export type TenantPersistence = (tenantId: string) => PersistenceProvider

export interface Governed {
  readonly key: string
  readonly name: string
  readonly primaryKey: string
  readonly governance: EntityGovernance
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly descriptor: EntityDescriptor<any>
}

/**
 * The runners see every row, soft-deleted ones too, and their deletes remove it: a soft delete would keep the data. The copy
 * keeps the `governance` declaration, so the delete guard still applies.
 */
export function governedEntities(entities: readonly GovernedEntity[]): readonly Governed[] {
  return entities.map(({ entity }) => {
    if (entity.governance === undefined) throw new ValidationError(`Entity "${entity.name}" has no governance declaration. Fix: declare "governance" on it or leave it out of the list.`)
    const { activeRowFilter: _filter, deletedAtField: _deletedAt, deleteStrategy, ...rest } = entity
    return Object.freeze({
      key: governanceEntityKey(entity),
      name: entity.name,
      primaryKey: entity.primaryKey ?? "id",
      governance: entity.governance,
      descriptor: { ...rest, ...(deleteStrategy === "forbidden" ? { deleteStrategy } : {}) },
    })
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the versioned and unversioned repository differ only in options
export const repositoryOf = (persistence: PersistenceProvider, governed: Governed): any => persistence.repository(governed.descriptor as never)

/** One keyset page in primary key order. Keyset, so deletes and updates between pages lose no row. */
export async function rowsAfter(persistence: PersistenceProvider, governed: Governed, filter: PredicateNode, after: string | number | undefined, limit: number): Promise<Row[]> {
  const where: PredicateNode = after === undefined ? filter : { kind: "and", filters: [filter, Predicate.gt(governed.primaryKey, after)] }
  const result = await repositoryOf(persistence, governed).findMany({ filter: where, sort: [{ field: governed.primaryKey, direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: limit } })
  return result.rows as Row[]
}

export const rowId = (governed: Governed, row: Row): string | number => row[governed.primaryKey] as string | number

export function rowHeld(holds: readonly LegalHold[], governed: Governed, row: Row): boolean {
  const subject = governed.governance.subject
  const value = subject === undefined ? undefined : row[subject.field]
  const target = {
    entity: governed.key,
    id: String(rowId(governed, row)),
    ...(subject === undefined || value === null || value === undefined ? {} : { subject: { type: subject.type, id: String(value) } }),
  }
  return holds.some((hold) => holdCovers(hold.target, target))
}

const actions = (governed: Governed): [string, PersonalFieldAction][] => Object.entries(governed.governance.personalFields ?? {})

/** The update that removes a row's personal values. A `destroy-key` field needs none: destroying the key is what erases it. */
export function anonymizingPatch(governed: Governed, row: Row): Row {
  const patch: Row = {}
  for (const [field, action] of actions(governed)) {
    if (action === "null" && row[field] !== null) patch[field] = null
    else if (typeof action === "object" && row[field] !== action.fixed) patch[field] = action.fixed
  }
  return patch
}

export const deletesRow = (governed: Governed): boolean => actions(governed).some(([, action]) => action === "delete")

export type RowOutcome = "deleted" | "anonymized" | "unchanged" | "held"

const versionOptions = (governed: Governed, row: Row): object =>
  governed.descriptor.versionField === undefined ? {} : { optimisticConcurrency: { expectedVersion: row[governed.descriptor.versionField] } }

/** The row by its key, while `still` holds for it: what made it due is decided by the statement that writes. */
const rowWhere = (governed: Governed, row: Row, still: PredicateNode): PredicateNode => ({ kind: "and", filters: [Predicate.eq(governed.primaryKey, rowId(governed, row)), still] })

async function anonymize(persistence: PersistenceProvider, holds: LegalHoldStore, tenantId: string, governed: Governed, row: Row, still: PredicateNode | undefined): Promise<RowOutcome> {
  return holds.shield(tenantId, async (active) => {
    if (rowHeld(active, governed, row)) return "held"
    const patch = anonymizingPatch(governed, row)
    if (Object.keys(patch).length === 0) return "unchanged"
    const repository = repositoryOf(persistence, governed)
    if (still === undefined) {
      await repository.update(rowId(governed, row), patch, versionOptions(governed, row))
      return "anonymized"
    }
    try {
      const { updatedCount } = await repository.updateOneWhere(rowWhere(governed, row, still), patch, versionOptions(governed, row))
      return updatedCount === 0 ? "unchanged" : "anonymized"
    } catch (error) {
      if (error instanceof NotFoundError) return "unchanged"
      throw error
    }
  })
}

/** The database refused a delete because something references the row. The adapters report it in different shapes. */
function isReferenced(error: unknown): boolean {
  if (error instanceof ConflictError || error instanceof BusinessRuleError) return true
  for (let current = error as { message?: unknown; code?: unknown; errno?: unknown; cause?: unknown } | undefined, depth = 0; current && depth < 5; current = current.cause as typeof current, depth += 1) {
    if (current.code === "23503" || current.errno === 1451 || /foreign key/i.test(String(current.message))) return true
  }
  return false
}

/**
 * Deletes or anonymizes one row. A delete carries the hold guard in its own statement. A row the database refuses to delete
 * because something references it is anonymized instead. With `still`, the write applies only while the row matches it, so a
 * row that stopped being due after it was read is left alone.
 */
export async function actOnRow(persistence: PersistenceProvider, holds: LegalHoldStore, tenantId: string, governed: Governed, row: Row, action: "delete" | "anonymize", still?: PredicateNode): Promise<RowOutcome> {
  if (action === "anonymize") return anonymize(persistence, holds, tenantId, governed, row, still)
  if (rowHeld(await holds.active(tenantId), governed, row)) return "held"
  try {
    const repository = repositoryOf(persistence, governed)
    if (still === undefined) await repository.delete(rowId(governed, row), versionOptions(governed, row))
    else if ((await repository.deleteWhere(rowWhere(governed, row, still), versionOptions(governed, row))).deletedCount === 0) return "unchanged"
    return "deleted"
  } catch (error) {
    if (error instanceof LegalHoldError) return "held"
    if (error instanceof NotFoundError) return "unchanged"
    if (!isReferenced(error)) throw error
    // Nothing to anonymize with means the row would keep what it had: the failure stands. (A row an earlier run already
    // anonymized reads as unchanged.)
    if (!Object.values(governed.governance.personalFields ?? {}).some((rule) => rule === "null" || typeof rule === "object")) throw error
    return anonymize(persistence, holds, tenantId, governed, row, still)
  }
}
