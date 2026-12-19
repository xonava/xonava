import { ConfigurationError } from "../domain/errors"

/**
 * How the list route reads rows under an ABAC bundle (docs/spec/query.md, "Projection pushdown under ABAC").
 *
 * Field visibility is decided against the durable row, so by default a list under a bundle reads every column and trims the
 * response afterwards. `abacProjection: "pushdown"` reads only the columns the request and the visibility decision need
 * (`resolveAbacReadSet`); the response is the same bytes. Opt-in: the default, `"full"`, changes nothing.
 */
export interface EntityListReadConfig {
  /** `"pushdown"`: a request with `fields` reads only the columns it needs. Default `"full"`. */
  readonly abacProjection?: "pushdown" | "full"
  /**
   * The columns the entity's `crud.list.projectResult` hook reads. The hook receives the rows the read produced, so a
   * hook that is not declared here forces a full read (it may read any column); a declared hook sees the requested fields,
   * the declared columns and the columns the read needs, and nothing else. Only valid with a `projectResult` hook.
   */
  readonly projectResultReads?: readonly string[]
}

export interface EntityListReadValidationInput {
  readonly entityName: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly routes: { readonly list: boolean }
  readonly hasProjectResult: boolean
}

const LIST_READ_KEYS = ["abacProjection", "projectResultReads"]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Definition-time validation of `list`: a malformed declaration is a configuration error, never a silent full or narrow read. */
export function assertEntityListRead(input: EntityListReadValidationInput, list: unknown): void {
  if (list === undefined) return
  const where = `Entity "${input.entityName}" list`
  if (!isPlainObject(list)) throw new ConfigurationError(`${where} must be an object. Fix: declare list as { abacProjection: "pushdown" }.`)
  for (const key of Object.keys(list)) if (!LIST_READ_KEYS.includes(key)) throw new ConfigurationError(`${where} has unknown key "${key}". Allowed: ${LIST_READ_KEYS.join(", ")}. Fix: remove "${key}" from list.`)
  if (!input.routes.list) throw new ConfigurationError(`${where} is declared but the entity disables the list route, so it could never apply. Fix: enable the list route or remove list.`)
  if (list.abacProjection !== undefined && list.abacProjection !== "pushdown" && list.abacProjection !== "full") {
    throw new ConfigurationError(`${where}.abacProjection must be "pushdown" or "full". Fix: set abacProjection to "pushdown" or "full".`)
  }
  const reads = list.projectResultReads
  if (reads === undefined) return
  if (!input.hasProjectResult) throw new ConfigurationError(`${where}.projectResultReads is declared but the entity has no crud.list.projectResult hook, so nothing reads those columns. Fix: remove projectResultReads or declare the hook.`)
  if (!Array.isArray(reads)) throw new ConfigurationError(`${where}.projectResultReads must be an array of field names. Fix: list the columns the projectResult hook reads.`)
  for (const field of reads) {
    if (typeof field !== "string" || !Object.hasOwn(input.fields, field)) throw new ConfigurationError(`${where}.projectResultReads lists "${String(field)}", which is not a field of the entity. Fix: list only fields the entity declares.`)
  }
  if (new Set(reads).size !== reads.length) throw new ConfigurationError(`${where}.projectResultReads lists a field twice. Fix: list each field once.`)
}
