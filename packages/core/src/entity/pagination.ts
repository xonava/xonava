import { ConfigurationError } from "../domain/errors"

/**
 * Cursor pagination of an entity's list route. The cursor integrity key is a secret and belongs to the runtime
 * (`CRUD()`'s `cursorIntegrity`); everything that can be reviewed in the definition is declared here.
 */
export interface EntityCursorPaginationConfig {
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

export type EntityPaginationConfig = { readonly strategy: "offset" } | EntityCursorPaginationConfig

export interface EntityPaginationValidationInput {
  readonly entityName: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly routes: { readonly list: boolean }
  readonly listDefaults: { readonly sortColumn?: string } | undefined
  /** The projection of a declared public list, when there is one. */
  readonly publicListFields: readonly string[] | undefined
}

const CURSOR_KEYS = ["strategy", "uniqueFields", "nullableFields", "maxCursorBytes", "cursorTtlMs"]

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
    for (const key of Object.keys(pagination)) if (key !== "strategy") throw new ConfigurationError(`${where} has unknown key "${key}" for the offset strategy. Fix: remove "${key}", or use strategy "cursor".`)
    return
  }
  if (pagination.strategy !== "cursor") throw new ConfigurationError(`${where}.strategy must be "offset" or "cursor". Fix: set strategy to "offset" or "cursor".`)
  for (const key of Object.keys(pagination)) if (!CURSOR_KEYS.includes(key)) throw new ConfigurationError(`${where} has unknown key "${key}". Allowed: ${CURSOR_KEYS.join(", ")}. Fix: remove "${key}" from pagination.`)
  if (!input.routes.list) throw new ConfigurationError(`${where} is declared but the entity disables the list route, so it could never be served. Fix: enable the list route or remove pagination.`)
  const unique = fieldList(`${where}.uniqueFields`, pagination.uniqueFields, input.fields)
  if (unique.length === 0) throw new ConfigurationError(`${where}.uniqueFields must list at least one field that identifies a row. Fix: list the primary key.`)
  const nullable = pagination.nullableFields === undefined ? [] : fieldList(`${where}.nullableFields`, pagination.nullableFields, input.fields)
  for (const key of ["maxCursorBytes", "cursorTtlMs"] as const) {
    const value = pagination[key]
    if (value !== undefined && !(Number.isSafeInteger(value) && (value as number) > 0)) throw new ConfigurationError(`${where}.${key} must be a positive safe integer. Fix: set ${key} to a positive integer.`)
  }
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
