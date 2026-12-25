import { carryMemberships } from "../entity/memberships"
import type { QueryOptions } from "../query/queryPlan"

/**
 * Some checks need fields on every returned row that the caller did not ask
 * for: the tenant field for tenant verification, every field of the required
 * authorization predicate for the fail-closed recheck. The one pattern is:
 * widen the repository projection, check the rows, strip the widened fields,
 * so the caller still receives exactly the projection it requested.
 */
export interface WidenedQuery {
  readonly options: QueryOptions | undefined
  /** Fields this call added to the projection and must remove from every returned row. Empty when nothing was added. */
  readonly stripFields: ReadonlySet<string>
}

/** Adds every missing `requiredFields` entry to the projection. Without a projection the adapter returns full rows and nothing is added. */
export function widenProjection(options: QueryOptions | undefined, requiredFields: Iterable<string>): WidenedQuery {
  const projection = options?.projection
  if (!projection) return { options, stripFields: new Set() }
  const present = new Set(projection.fields)
  const added = new Set<string>()
  for (const field of requiredFields) if (!present.has(field)) added.add(field)
  if (added.size === 0) return { options, stripFields: added }
  return { options: { ...options, projection: { ...projection, fields: [...projection.fields, ...added] } }, stripFields: added }
}

/** Removes the fields {@link widenProjection} added. Returns the row itself when none were added. */
export function stripWidenedFields<T>(row: T, stripFields: ReadonlySet<string>): T {
  if (stripFields.size === 0 || typeof row !== "object" || row === null) return row
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) if (!stripFields.has(key)) rest[key] = value
  return carryMemberships(row, rest as T)
}
