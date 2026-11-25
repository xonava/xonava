import type { PolicyOperator } from "./abacPolicySchema"
import type { AbacFieldType } from "./coercePolicyValue"

export interface AbacFieldDefinition {
  key: string
  type: AbacFieldType
  operators: PolicyOperator[]
  /**
   * `date` fields only. Strict calendar dates on write, on by default: the
   * field accepts only a real `YYYY-MM-DD` string. Any `Date` (even at UTC
   * midnight, because drivers serialize a `Date` in the process's local time
   * zone and storage could write a different day than the one authorized),
   * number or other type is a `ValidationError` raised before authorization.
   * Set `strictDate: false` to opt out and keep the lenient behaviour, which
   * accepts a `Date` as an instant. Unset is the same as `true`.
   */
  strictDate?: boolean
}

export interface AbacModuleCatalog {
  moduleKey: string
  actions: string[]
  capabilities: string[]
  fields: Record<string, AbacFieldDefinition>
}

/**
 * Register an ABAC module catalog.  The `fields` map is normalised to a
 * null-prototype object so that downstream lookups via `Object.hasOwn()`
 * cannot be spoofed by inherited properties such as `__proto__`,
 * `constructor`, or `toString`.
 */
export function defineAbacModule(catalog: AbacModuleCatalog): AbacModuleCatalog {
  const safeFields = {} as Record<string, AbacFieldDefinition>
  Object.setPrototypeOf(safeFields, null)
  for (const key of Object.keys(catalog.fields)) {
    safeFields[key] = catalog.fields[key]!
  }
  return { ...catalog, fields: safeFields }
}
