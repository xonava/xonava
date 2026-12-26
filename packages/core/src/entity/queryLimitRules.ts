import type { SettingRules } from "../domain/settings"
import { DEFAULT_MAX_SEARCHABLE_COLUMNS, DEFAULT_MIN_SEARCH_CHARS, DEFAULT_QUERY_BUDGET } from "../query/queryBudget"
import type { EntityQueryLimits } from "./defineEntity"

/** One query parameter holds at most 64 KiB, so no larger filter or sort could arrive. */
const MAX_QUERY_JSON_BYTES = 64 * 1024

/** Sort keys one list request may name. */
export const DEFAULT_LIST_SORT_FIELDS = 3

/** `queryLimits` of an entity: the default and the range of each. */
export const QUERY_LIMIT_RULES: SettingRules<EntityQueryLimits> = Object.freeze({
  maxPredicateDepth: { default: DEFAULT_QUERY_BUDGET.maxPredicateDepth, min: 1, max: 64 },
  maxPredicateNodes: { default: DEFAULT_QUERY_BUDGET.maxPredicateNodes, min: 1, max: 10_000 },
  maxOrBranches: { default: DEFAULT_QUERY_BUDGET.maxOrBranches, min: 1, max: 10_000 },
  maxInValues: { default: DEFAULT_QUERY_BUDGET.maxInValues, min: 1, max: 10_000 },
  maxSortFields: { default: DEFAULT_LIST_SORT_FIELDS, min: 1, max: 16 },
  maxProjectionFields: { default: DEFAULT_QUERY_BUDGET.maxProjectionFields, min: 1, max: 1_000 },
  maxSearchBytes: { default: DEFAULT_QUERY_BUDGET.maxSearchBytes, min: 1, max: 65_536 },
  maxSearchableColumns: { default: DEFAULT_MAX_SEARCHABLE_COLUMNS, min: 1, max: 100 },
  minSearchChars: { default: DEFAULT_MIN_SEARCH_CHARS, min: 1, max: 100 },
  maxFilterJsonBytes: { default: MAX_QUERY_JSON_BYTES, min: 1, max: MAX_QUERY_JSON_BYTES },
  maxSortJsonBytes: { default: MAX_QUERY_JSON_BYTES, min: 1, max: MAX_QUERY_JSON_BYTES },
  maxCount: { min: 1, max: 1_000_000_000 },
})
