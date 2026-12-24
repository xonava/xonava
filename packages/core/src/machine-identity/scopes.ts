/*
 * Scopes narrow what a key may do. `operation:<key>` allows one operation; `entity:<module>:<action>` allows one action on a
 * module, together with the framework CRUD operations that perform it. Every scope is checked against the catalog the
 * application registers, so a misspelt scope is refused instead of silently granting nothing or something else.
 */
import { ConfigurationError, ValidationError } from "../domain/errors"
import { MAX_RESTRICTION_ENTRIES } from "../domain/principalRestriction"

export interface ScopeCatalog {
  /** Operation keys a scope may name. */
  readonly operations: readonly string[]
  /** Module (entity) keys and the actions a scope may name on each. */
  readonly entities: Readonly<Record<string, readonly string[]>>
}

/** The CRUD operations of an entity action; any other action maps to the operation `<module>.<action>`. */
const CRUD_OPERATIONS: Readonly<Record<string, readonly string[]>> = { read: ["list", "detail"] }

export interface ExpandedScopes {
  readonly operations: readonly string[]
  readonly actions: readonly string[]
}

const own = (record: Readonly<Record<string, readonly string[]>>, key: string): readonly string[] | undefined => Object.hasOwn(record, key) ? record[key] : undefined

/** What one scope grants, or `null` when the catalog does not register it. */
function grantsOf(catalog: ScopeCatalog, scope: string): ExpandedScopes | null {
  if (scope.startsWith("operation:")) {
    const key = scope.slice("operation:".length)
    return catalog.operations.includes(key) ? { operations: [key], actions: [] } : null
  }
  const match = /^entity:([^:]+):([^:]+)$/.exec(scope)
  if (match === null) return null
  const [, module, action] = match as unknown as [string, string, string]
  if (!own(catalog.entities, module)?.includes(action)) return null
  return { operations: (own(CRUD_OPERATIONS, action) ?? [action]).map((name) => `${module}.${name}`), actions: [`${module}:${action}`] }
}

/** The union of what the registered scopes grant. A scope the catalog no longer registers grants nothing. */
export function expandScopes(catalog: ScopeCatalog, scopes: readonly string[]): ExpandedScopes {
  const operations = new Set<string>()
  const actions = new Set<string>()
  for (const scope of scopes) {
    const grant = grantsOf(catalog, scope)
    if (grant === null) continue
    for (const key of grant.operations) operations.add(key)
    for (const action of grant.actions) actions.add(action)
  }
  return { operations: [...operations].sort(), actions: [...actions].sort() }
}

/** Validates requested scopes at creation: registered, without duplicates, and small enough to travel with the principal. */
export function validateScopes(catalog: ScopeCatalog, scopes: unknown): readonly string[] {
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) throw new ValidationError("scopes must be an array of strings.")
  const unique = [...new Set(scopes as string[])].sort()
  for (const scope of unique) {
    if (grantsOf(catalog, scope) === null) throw new ValidationError(`Unknown scope "${scope.slice(0, 128)}". Fix: use operation:<key> or entity:<module>:<action> from the registered scope catalog.`)
  }
  const expanded = expandScopes(catalog, unique)
  if (expanded.operations.length > MAX_RESTRICTION_ENTRIES || expanded.actions.length > MAX_RESTRICTION_ENTRIES) throw new ValidationError(`A key may hold at most ${MAX_RESTRICTION_ENTRIES} operations and actions. Fix: issue narrower keys.`)
  return unique
}

export function assertScopeCatalog(catalog: ScopeCatalog): void {
  const names = [...(catalog?.operations ?? []), ...Object.keys(catalog?.entities ?? {}), ...Object.values(catalog?.entities ?? {}).flat()]
  if (!Array.isArray(catalog?.operations) || typeof catalog.entities !== "object" || names.some((name) => typeof name !== "string" || name.length === 0)) {
    throw new ConfigurationError("Scope catalog refused: it needs operations (an array of operation keys) and entities (module keys with their actions).")
  }
}
