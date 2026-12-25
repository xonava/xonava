import { ConfigurationError } from "../domain/errors"
import { assertSettings, type SettingRules } from "../domain/settings"

/**
 * Cursor pagination of an entity's list route. The cursor integrity key is a secret and belongs to the runtime
 * (`CRUD()`'s `cursorIntegrity`); everything that can be reviewed in the definition is declared here.
 */
export interface EntityCursorPaginationConfig extends EntityPageSizeConfig {
  readonly strategy: "cursor"
  /** The fields whose combination identifies one row; every cursor ordering must end with one of them (typically the primary key). */
  readonly uniqueFields: readonly string[]
  /** Sortable fields that can hold null; a cursor ordering on one of them must say where nulls sort. */
  readonly nullableFields?: readonly string[]
  /** The largest cursor payload, in bytes (default 8192). */
  readonly maxCursorBytes?: number
  /** Opt-in cursor lifetime in milliseconds: issued cursors then carry an integrity-protected expiry. */
  readonly cursorTtlMs?: number
}

/** Rows a list page holds when the request names no size. */
export const DEFAULT_LIST_PAGE_SIZE = 10
/** The most rows one list page may hold. The repositories read no larger page, so it can only be lowered. */
export const MAX_LIST_PAGE_SIZE = 100

/** How large the pages of a list are, whichever strategy it uses. */
export interface EntityPageSizeConfig {
  /** Rows of a page when the request names no size (default 10). */
  readonly pageSize?: number
  /** The largest page a request may ask for (default and maximum 100). A larger one is refused with 400. */
  readonly maxPageSize?: number
}

/** How a list reports its total: `exact` counts every match, `bounded` counts up to `totalCap`, `none` runs no count. */
export type EntityListTotalMode = "exact" | "bounded" | "none"

/** The total of a bounded list stops counting here unless `totalCap` says otherwise. */
export const DEFAULT_LIST_TOTAL_CAP = 10_000
/** An offset page deeper than this many rows is refused unless `maxOffset` says otherwise. */
export const DEFAULT_LIST_MAX_OFFSET = 10_000

/**
 * Offset pagination of an entity's list route (the default strategy). Every setting is optional and can be tightened per
 * request (`?total=none`) or overridden per route through `CRUD()`.
 */
export interface EntityOffsetPaginationConfig extends EntityPageSizeConfig {
  readonly strategy: "offset"
  /**
   * What a page reports as its total (default `"bounded"`). `"bounded"` counts at most `totalCap` rows and sets
   * `rowCountCapped` when more match; `"exact"` counts every match; `"none"` runs no count and reports
   * `pageInfo.hasNextPage` instead of `rowCount`.
   */
  readonly total?: EntityListTotalMode
  /** The most rows a bounded total counts (default 10 000). */
  readonly totalCap?: number
  /** The deepest offset, in rows, a page may start at (default 10 000); deeper pages are refused and must use a cursor. */
  readonly maxOffset?: number
}

export type EntityPaginationConfig = EntityOffsetPaginationConfig | EntityCursorPaginationConfig

const TOTAL_MODES: readonly string[] = ["exact", "bounded", "none"]

/** The settings of a list that pages by offset, as the runtime, the entity and `CRUD()` may give them. */
export type ListPaginationSettings = Omit<EntityOffsetPaginationConfig, "strategy">

/** The page sizes of `pagination`, for both strategies. */
export const PAGE_SIZE_RULES: SettingRules<EntityPageSizeConfig> = Object.freeze({
  pageSize: { default: DEFAULT_LIST_PAGE_SIZE, min: 1, max: MAX_LIST_PAGE_SIZE },
  maxPageSize: { default: MAX_LIST_PAGE_SIZE, min: 1, max: MAX_LIST_PAGE_SIZE },
})
/** `pagination` of an offset list: the default and the range of each. */
export const OFFSET_PAGINATION_RULES: SettingRules<ListPaginationSettings> = Object.freeze({
  total: { default: "bounded", oneOf: TOTAL_MODES },
  totalCap: { default: DEFAULT_LIST_TOTAL_CAP, min: 1, max: 10_000_000 },
  maxOffset: { default: DEFAULT_LIST_MAX_OFFSET, min: 0, max: 100_000_000 },
  ...PAGE_SIZE_RULES,
})
const CURSOR_NUMBER_RULES: SettingRules<EntityPageSizeConfig & Pick<EntityCursorPaginationConfig, "maxCursorBytes" | "cursorTtlMs">> = Object.freeze({
  ...PAGE_SIZE_RULES,
  maxCursorBytes: { default: 8192, min: 1, max: 32_768 },
  cursorTtlMs: { min: 1, max: 31_536_000_000 },
})

/** Whether a value is one of the three total modes. */
export function isListTotalMode(value: unknown): value is EntityListTotalMode {
  return typeof value === "string" && TOTAL_MODES.includes(value)
}

export interface EntityPaginationValidationInput {
  readonly entityName: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly routes: { readonly list: boolean }
  readonly listDefaults: { readonly sortColumn?: string } | undefined
  /** The projection of a declared public list, when there is one. */
  readonly publicListFields: readonly string[] | undefined
}

const CURSOR_KEYS = ["strategy", "uniqueFields", "nullableFields", ...Object.keys(CURSOR_NUMBER_RULES)]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function fieldList(label: string, value: unknown, fields: Readonly<Record<string, unknown>>): readonly string[] {
  if (!Array.isArray(value)) throw new ConfigurationError(`${label} must be an array of field names. Fix: declare ${label} as a list of the entity's fields.`)
  for (const field of value) {
    if (typeof field !== "string" || !Object.hasOwn(fields, field)) throw new ConfigurationError(`${label} lists "${String(field)}", which is not a field of the entity. Fix: list only fields the entity declares.`)
  }
  if (new Set(value).size !== value.length) throw new ConfigurationError(`${label} lists a field twice. Fix: list each field once.`)
  return value as readonly string[]
}

/**
 * Definition-time validation of `pagination`. A cursor route needs an ordering that always ends with a unique field, so the
 * default ordering (what a request without `sorting` uses) must be one, and a public list may only carry sort values of fields
 * its projection exposes.
 */
export function assertEntityPagination(input: EntityPaginationValidationInput, pagination: unknown): void {
  if (pagination === undefined) return
  const where = `Entity "${input.entityName}" pagination`
  if (!isPlainObject(pagination)) throw new ConfigurationError(`${where} must be an object. Fix: declare pagination as { strategy: "offset" } or { strategy: "cursor", uniqueFields: [...] }.`)
  if (pagination.strategy === "offset") {
    const { strategy: _strategy, ...settings } = pagination
    assertSettings(where, OFFSET_PAGINATION_RULES, settings)
    return
  }
  if (pagination.strategy !== "cursor") throw new ConfigurationError(`${where}.strategy must be "offset" or "cursor". Fix: set strategy to "offset" or "cursor".`)
  for (const key of Object.keys(pagination)) if (!CURSOR_KEYS.includes(key)) throw new ConfigurationError(`${where} has unknown key "${key}". Allowed: ${CURSOR_KEYS.join(", ")}. Fix: remove "${key}" from pagination.`)
  if (!input.routes.list) throw new ConfigurationError(`${where} is declared but the entity disables the list route, so it could never be served. Fix: enable the list route or remove pagination.`)
  const unique = fieldList(`${where}.uniqueFields`, pagination.uniqueFields, input.fields)
  if (unique.length === 0) throw new ConfigurationError(`${where}.uniqueFields must list at least one field that identifies a row. Fix: list the primary key.`)
  const nullable = pagination.nullableFields === undefined ? [] : fieldList(`${where}.nullableFields`, pagination.nullableFields, input.fields)
  assertSettings(where, CURSOR_NUMBER_RULES, Object.fromEntries(Object.keys(CURSOR_NUMBER_RULES).map((key) => [key, pagination[key]])))
  const sortColumn = input.listDefaults?.sortColumn
  if (sortColumn === undefined || !unique.includes(sortColumn)) {
    throw new ConfigurationError(`${where} needs listDefaults.sortColumn to be one of uniqueFields (${unique.join(", ")}): a list request without \`sorting\` pages by that column, and a cursor ordering must end with a unique field. Fix: set listDefaults.sortColumn to a unique field.`)
  }
  if (nullable.includes(sortColumn)) throw new ConfigurationError(`${where}.nullableFields lists "${sortColumn}", the default ordering column, which must be unique and non-null. Fix: remove it from nullableFields.`)
  if (input.publicListFields !== undefined) {
    for (const field of unique) {
      if (!input.publicListFields.includes(field)) throw new ConfigurationError(`${where} lists "${field}", which the public list projection does not expose; a cursor carries the sort values of the row it points at, so it would reveal "${field}". Fix: add "${field}" to publicRead.list.fields, or take it out of pagination.`)
    }
  }
}
