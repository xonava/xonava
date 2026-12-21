import type { PredicateNode } from "@xonava/core/domain"

/**
 * Whether the filter can match at most one row because it requires the primary key to equal a (non-null) value: a top-level
 * equality on the key, or one anywhere along nested ANDs. A primary key is unique under the column's own collation and the
 * compiler's equality is that collation or an exact one (finer), so such a filter cannot match two rows, which lets a
 * single-row write skip its "which rows match" lookup. OR, NOT and every other shape return false.
 */
export function filterPinsPrimaryKey(filter: PredicateNode, primaryKey: string): boolean {
  switch (filter.kind) {
    case "condition":
      return filter.op === "eq" && filter.field === primaryKey && filter.value !== null && filter.value !== undefined
    case "and":
      return filter.filters.some((child) => filterPinsPrimaryKey(child, primaryKey))
    default:
      return false
  }
}
