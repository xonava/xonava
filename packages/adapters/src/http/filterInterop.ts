import { Predicate, type PredicateNode, type PredicateOp, type PredicatePrimitive, type PredicateRangeValue, type PredicateValue } from "@xonava/core/domain"
import type { FilterFieldMeta, FilterFieldType } from "@xonava/core/domain"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { DEFAULT_LIST_SORT_FIELDS, type EntitySearchStrategy } from "@xonava/core/entity"
import { DEFAULT_MAX_SEARCHABLE_COLUMNS, DEFAULT_MIN_SEARCH_CHARS, DEFAULT_QUERY_BUDGET, type SortSpec } from "@xonava/core/query"

export type { FilterFieldMeta, FilterFieldType }

export const DEFAULT_MAX_QUERY_JSON_BYTES = 64 * 1024

function assertByteBound(value: string, maxBytes: number, message: string): void {
  if (new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new ValidationError(message)
  }
}

export interface FilterCondition {
  field: string
  operator: string
  value?: unknown
}

export interface FilterGroup {
  logic?: "AND" | "OR"
  conditions?: Array<FilterCondition | FilterGroup>
  search?: string
}

function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value
  if (typeof value === "number" || typeof value === "string") {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? undefined : date
  }
  return undefined
}

function coerceByKind(value: unknown, kind?: FilterFieldType): unknown {
  if (kind === "date") {
    const date = toDate(value)
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : value
  }
  if (kind === "number") {
    const number = Number(value)
    return Number.isFinite(number) ? number : value
  }
  if (kind === "boolean") {
    if (value === "true") return true
    if (value === "false") return false
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isFilterGroup(value: unknown): value is FilterGroup {
  return isRecord(value) && Array.isArray(value.conditions)
}

function toPredicatePrimitive(value: unknown): PredicatePrimitive | undefined {
  if (
    value === null
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
    || value instanceof Date
  ) {
    return value
  }

  return undefined
}

function toPredicateRangeValue(value: unknown): PredicateRangeValue | undefined {
  if (Array.isArray(value) && value.length === 2) {
    const from = toPredicatePrimitive(value[0])
    const to = toPredicatePrimitive(value[1])
    if (from !== undefined && to !== undefined) {
       return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
    }
  }

  if (isRecord(value)) {
    const from = toPredicatePrimitive(value.from)
    const to = toPredicatePrimitive(value.to)
    if (from !== undefined || to !== undefined) {
       return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
    }
  }

  return undefined
}

function toPredicateValue(value: unknown): PredicateValue | undefined {
  const primitive = toPredicatePrimitive(value)
  if (primitive !== undefined || value === null) return primitive

  if (Array.isArray(value)) {
    const normalized = value
      .map((item) => toPredicatePrimitive(item))
      .filter((item): item is PredicatePrimitive => item !== undefined)

    if (normalized.length === value.length) {
      return normalized
    }

    const rangeValue = toPredicateRangeValue(value)
    if (rangeValue) return rangeValue
  }

  return toPredicateRangeValue(value)
}

function encodedValueByteLength(value: unknown): number {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength
  if (value === null || value === undefined) return 0
  if (typeof value === "number" || typeof value === "boolean" || value instanceof Date) {
    return new TextEncoder().encode(String(value)).byteLength
  }
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

const OPERATOR_MAP = new Map<string, PredicateOp>([
  ["eq", "eq"],
  ["neq", "neq"],
  ["contains", "contains"],
  ["startsWith", "startsWith"],
  ["endsWith", "endsWith"],
  ["isEmpty", "isEmpty"],
  ["isNotEmpty", "isNotEmpty"],
  ["gt", "gt"],
  ["lt", "lt"],
  ["gte", "gte"],
  ["lte", "lte"],
  ["isTrue", "isTrue"],
  ["isFalse", "isFalse"],
  ["isNull", "isNull"],
  ["isNotNull", "isNotNull"],
  ["between", "between"],
  ["in", "in"],
])

function normalizeOperator(operator: string | undefined): PredicateOp | undefined {
  const raw = operator ?? "eq"
  return OPERATOR_MAP.get(raw)
}

const VALUELESS_OPERATORS = new Set<PredicateOp>([
  "isEmpty",
  "isNotEmpty",
  "isTrue",
  "isFalse",
  "isNull",
  "isNotNull",
])

export function predicateFromFilterCondition(
  condition: unknown,
  allowedFields?: string[],
  fieldMetaMap?: Record<string, FilterFieldMeta>,
  limits?: FilterGroupLimits,
): PredicateNode | undefined {
  if (!isRecord(condition) || typeof condition.field !== "string" || condition.field.length === 0) {
    throw new ValidationError("Filter condition must include a non-empty field")
  }
  if (condition.operator !== undefined && typeof condition.operator !== "string") {
    throw new ValidationError(`Invalid filter operator for field "${condition.field}"`)
  }
  // Own-property lookup only: an inherited key (constructor, __proto__, ...)
  // must never resolve to metadata or remap the queried column.
  const meta = fieldMetaMap && Object.hasOwn(fieldMetaMap, condition.field) ? fieldMetaMap[condition.field] : undefined
  const field = typeof meta?.columnName === "string" && meta.columnName.length > 0 ? meta.columnName : condition.field
  if (allowedFields && !allowedFields.includes(field)) {
    throw new ValidationError(`Filtering by field "${condition.field}" is not allowed`)
  }
  const op = normalizeOperator(condition.operator)
  if (!op) throw new ValidationError(`Invalid filter operator "${condition.operator}"`)

  if (
    meta?.kind === "date"
    && op === "eq"
    && typeof condition.value === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(condition.value)
  ) {
    const dayStart = new Date(`${condition.value}T00:00:00.000Z`)
    const dayEnd = new Date(`${condition.value}T23:59:59.999Z`)
    if (!Number.isNaN(dayStart.getTime()) && !Number.isNaN(dayEnd.getTime())) {
      return Predicate.between(field, { from: dayStart.toISOString(), to: dayEnd.toISOString() })
    }
  }

   const predicate = {
     kind: "condition",
     field,
     op,
   } as const
    const hasValue = condition.value !== undefined
    if (!hasValue && !VALUELESS_OPERATORS.has(op)) {
      throw new ValidationError(`Filter operator "${op}" requires a value`)
    }
    const value = toPredicateValue(coerceByKind(condition.value, meta?.kind))
    if (hasValue && value === undefined) {
      throw new ValidationError(`Invalid filter value for field "${condition.field}"`)
    }
    if (hasValue && limits?.maxFilterValueBytes !== undefined) {
      if (encodedValueByteLength(value) > limits.maxFilterValueBytes) {
        throw new ValidationError(`Filter value for field "${condition.field}" exceeds the maximum of ${limits.maxFilterValueBytes} UTF-8 bytes`)
      }
    }
    return value === undefined ? predicate : { ...predicate, value }
}

/** What one filter may be, before it is a query plan. `maxPredicateDepth` and `maxPredicateNodes` are the entity's `queryLimits`. */
export interface FilterGroupLimits {
  maxFilterValueBytes?: number
  maxPredicateDepth?: number
  maxPredicateNodes?: number
}

export function predicateFromFilterGroup(
  group: FilterGroup,
  allowedFields?: string[],
  fieldMetaMap?: Record<string, FilterFieldMeta>,
  depth = 0,
  limits?: FilterGroupLimits,
): PredicateNode | undefined {
  const state = { count: 0 }
  return parseFilterGroup(group, allowedFields, fieldMetaMap, depth, state, limits)
}

function parseFilterGroup(
  group: FilterGroup,
  allowedFields?: string[],
  fieldMetaMap?: Record<string, FilterFieldMeta>,
  depth = 0,
  state: { count: number } = { count: 0 },
  limits?: FilterGroupLimits,
): PredicateNode | undefined {
  if (!isRecord(group)) throw new ValidationError("Filter group must be an object")
  if (depth > (limits?.maxPredicateDepth ?? DEFAULT_QUERY_BUDGET.maxPredicateDepth)) throw new ValidationError("Filter nesting depth exceeds the maximum")
  if (group.logic !== undefined && group.logic !== "AND" && group.logic !== "OR") {
    throw new ValidationError("Filter group logic must be AND or OR")
  }
  if (group.conditions !== undefined && !Array.isArray(group.conditions)) {
    throw new ValidationError("Filter group conditions must be an array")
  }
  if (group.search !== undefined && typeof group.search !== "string") {
    throw new ValidationError("Filter search must be a string")
  }
  const maxConditions = limits?.maxPredicateNodes ?? DEFAULT_QUERY_BUDGET.maxPredicateNodes
  const conditions: unknown[] = Array.isArray(group.conditions) ? group.conditions : []

  const predicates: PredicateNode[] = []

  if (conditions.length > 0) {
    for (const condition of conditions) {
      if (++state.count > maxConditions) {
        throw new ValidationError(`Filter condition count exceeds the maximum of ${maxConditions}`)
      }
      if (isFilterGroup(condition)) {
        const nested = parseFilterGroup(condition, allowedFields, fieldMetaMap, depth + 1, state, limits)
        if (nested) predicates.push(nested)
      } else {
        const cond = predicateFromFilterCondition(condition, allowedFields, fieldMetaMap, limits)
        if (cond) predicates.push(cond)
      }
    }
  }

  if (predicates.length === 0) return undefined
  if (predicates.length === 1) return predicates[0]
  return group.logic === "OR" ? Predicate.or(...predicates) : Predicate.and(...predicates)
}

/** The rows a full-text provider matched, as the entity's key values. `idField` is the entity's primary key. */
export interface FullTextMatches {
  idField: string
  ids: readonly string[]
}

export function searchToPredicate(
  searchTerm: string,
  searchableColumns: string[],
  strategy?: EntitySearchStrategy,
  fullText?: FullTextMatches,
): PredicateNode | undefined {
  // Full-text search has no persistence-neutral operator: the bound SearchPort names the matching keys and they are
  // conjoined as a key list. It must never degrade to a contains/prefix probe, so without the provider's answer it refuses.
  if (strategy?.kind === "fullText") {
    if (fullText === undefined) {
      throw new ConfigurationError(
        `Search strategy "fullText"${strategy.indexName ? ` (index "${strategy.indexName}")` : ""} needs its SearchPort to answer before the list can filter. Fix: bind the port (searchPorts) in CRUD(), do not call the predicate builder directly`
      )
    }
    return fullText.ids.length === 0 ? Predicate.alwaysFalse() : Predicate.in(fullText.idField, [...fullText.ids])
  }
  // The default is a prefix (`term%`), which an index can serve. Substring (`%term%`) reads the whole table and is an explicit opt-in.
  const build = strategy?.kind === "contains" ? Predicate.contains : Predicate.startsWith
  const predicates = searchableColumns
    .filter((col) => col)
    .map((col) => build(col, searchTerm))
  if (predicates.length === 0) return undefined
  return predicates.length === 1
       ? predicates[0]!
    : Predicate.or(...predicates)
}

export interface SearchLimits extends FilterGroupLimits {
  maxSearchBytes?: number
  maxSearchableColumns?: number
  minSearchChars?: number
  maxFilterJsonBytes?: number
}

function parseFiltersObject(filters: string, limits: SearchLimits): Record<string, unknown> {
  const maxFilterJsonBytes = limits.maxFilterJsonBytes ?? DEFAULT_MAX_QUERY_JSON_BYTES
  assertByteBound(filters, maxFilterJsonBytes, `Filters JSON exceeds the maximum of ${maxFilterJsonBytes} UTF-8 bytes`)
  let parsed: unknown
  try {
    parsed = JSON.parse(filters)
  } catch {
    throw new ValidationError("Invalid filters JSON")
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) {
    throw new ValidationError("Filters must be a JSON object")
  }
  return parsed
}

/** The caller's search text after the byte, length and fan-out limits, or `undefined` when the request searches nothing. */
function checkedSearchText(parsed: Record<string, unknown>, searchableColumns: string[], limits: SearchLimits, strategy?: EntitySearchStrategy): string | undefined {
  if (!(typeof parsed.search === "string" && parsed.search.length > 0 && searchableColumns.length > 0)) return undefined
  if (limits.maxSearchBytes !== undefined && new TextEncoder().encode(parsed.search).byteLength > limits.maxSearchBytes) {
    throw new ValidationError(`Search text exceeds the maximum of ${limits.maxSearchBytes} UTF-8 bytes`)
  }
  const minChars = limits.minSearchChars ?? DEFAULT_MIN_SEARCH_CHARS
  if ([...parsed.search].length < minChars) {
    throw new ValidationError(`Search text must be at least ${minChars} characters`)
  }
  // A full-text search reads one index whatever the number of columns it covers.
  const maxColumns = limits.maxSearchableColumns ?? DEFAULT_MAX_SEARCHABLE_COLUMNS
  if (strategy?.kind !== "fullText" && searchableColumns.length > maxColumns) {
    throw new ValidationError(`Search fanout exceeds the maximum of ${maxColumns} columns`)
  }
  return parsed.search
}

/** The search text a list request carries, validated, so a full-text provider can be asked before the predicate is built. */
export function searchTextOf(
  filters: string,
  searchableColumns: string[],
  limits: SearchLimits = {},
  strategy?: EntitySearchStrategy,
): string | undefined {
  if (!filters) return undefined
  return checkedSearchText(parseFiltersObject(filters, limits), searchableColumns, limits, strategy)
}

export function filtersToPredicate(
  filters: string,
  searchableColumns: string[],
  filterableColumns?: string[],
  fieldMetaMap?: Record<string, FilterFieldMeta>,
  limits: SearchLimits = {},
  strategy?: EntitySearchStrategy,
  fullText?: FullTextMatches,
): PredicateNode | undefined {
  if (!filters) return undefined
  const parsed = parseFiltersObject(filters, limits)

  const predicates: PredicateNode[] = []

  const searchText = checkedSearchText(parsed, searchableColumns, limits, strategy)
  if (searchText !== undefined) {
    const searchPred = searchToPredicate(searchText, searchableColumns, strategy, fullText)
    if (searchPred) predicates.push(searchPred)
  }

  const filterPred = predicateFromFilterGroup(parsed, filterableColumns, fieldMetaMap, 0, limits)
  if (filterPred) predicates.push(filterPred)

  if (predicates.length === 0) return undefined
  if (predicates.length === 1) return predicates[0]
  return Predicate.and(...predicates)
}

export interface ParseSortOptions {
  allowedFields?: string[]
  maxKeys?: number
  maxBytes?: number
}

export function parseSortString(sorting?: string, options: ParseSortOptions = {}): SortSpec[] | undefined {
  if (!sorting) return undefined
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_QUERY_JSON_BYTES
  assertByteBound(sorting, maxBytes, `Sorting JSON exceeds the maximum of ${maxBytes} UTF-8 bytes`)
  let parsed: unknown
  try {
    parsed = JSON.parse(sorting)
  } catch {
    throw new ValidationError("Invalid sorting JSON")
  }
  if (!Array.isArray(parsed)) throw new ValidationError("Sorting must be a JSON array")
  const maxKeys = options.maxKeys ?? DEFAULT_LIST_SORT_FIELDS
  if (parsed.length > maxKeys) throw new ValidationError(`Sorting supports at most ${maxKeys} keys`)
  return parsed.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
      throw new ValidationError(`Invalid sort entry at index ${index}`)
    }
    if (options.allowedFields && !options.allowedFields.includes(entry.id)) {
      throw new ValidationError(`Sorting by field "${entry.id}" is not allowed`)
    }
    if (entry.desc !== undefined && typeof entry.desc !== "boolean") {
      throw new ValidationError(`Invalid sort direction at index ${index}`)
    }
    return {
      field: entry.id,
      direction: entry.desc ? "desc" as const : "asc" as const,
    }
  })
}
