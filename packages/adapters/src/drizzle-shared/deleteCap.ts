import { ValidationError } from "@xonava/core/domain"

/** The `maxRows` of a `deleteWhere` call, or undefined when the call is not capped. A cap that is not a positive safe integer is refused. */
export function resolveDeleteCap(entityName: string, maxRows: number | undefined): number | undefined {
  if (maxRows === undefined) return undefined
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new ValidationError(`deleteWhere maxRows for ${entityName} must be a positive integer. Fix: pass a whole number of rows of at least 1, or omit maxRows to delete every match.`)
  return maxRows
}
