import { ConfigurationError } from "../domain/errors"
import type { CompiledEntityDefinition } from "./compileEntity"

/**
 * Relations between entities, declared by key.
 *
 * - `many-to-one`: this row holds the key (`localKey`) of at most one target row (`targetKey`, normally the target's primary key).
 * - `one-to-one`: at most one target row holds this row's key; the key columns are unique on the target side.
 * - `one-to-many`: any number of target rows hold this row's key.
 *
 * A relation is data about how rows join, never an authorization decision: an included entity is always read through
 * its own read authorization (see `docs/spec/relations.md`).
 */
export type RelationKind = "one-to-one" | "many-to-one" | "one-to-many"

/** The compiled entity a relation points at. A thunk, so entities that reference each other can be declared in either order. */
// A relation reaches entities whose row and body types differ from its owner's; the executor works on plain rows.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RelationTargetDefinition = CompiledEntityDefinition<any, any, any, any, any, any, any>

export interface EntityRelationInput<TRow = Record<string, unknown>> {
  readonly kind: RelationKind
  /** The target entity, resolved lazily (at CRUD(), OpenAPI generation and include planning), never at definition time. */
  readonly target: () => RelationTargetDefinition
  /** A field of THIS entity. */
  readonly localKey: keyof TRow & string
  /** A field of the TARGET entity. */
  readonly targetKey: string
}

export type EntityRelations<TRow = Record<string, unknown>> = Readonly<Record<string, EntityRelationInput<TRow>>>

/**
 * A relation as the definition's type states it: kind and lazy target. Use it to name a relation in an interface when two
 * definitions refer to each other and the target cannot be inferred (TypeScript cannot infer a cycle through explicit type arguments):
 * `interface UserRelations { readonly posts: RelationTo<"one-to-many", PostDefinition> }`.
 */
export interface RelationTo<TKind extends RelationKind, TTarget extends RelationTargetDefinition = RelationTargetDefinition, TLocalKey extends string = string> {
  readonly kind: TKind
  readonly target: () => TTarget
  readonly localKey: TLocalKey
  readonly targetKey: string
}

/** Key of the type-level carrier of a definition's relation and include types; the property never exists at runtime. */
export declare const RELATION_TYPES: unique symbol

/**
 * The relations a definition carries in its type when none are inferred: none. A definition created with explicit type
 * arguments (`defineEntity<Row, Create>(...)`) cannot infer them, since TypeScript has no partial inference; its relations
 * are then untyped (see the typed client's `TRelations` override).
 */
export type NoRelations = Readonly<Record<never, never>>
/** The include allowlists a definition carries in its type when none are inferred: none. */
export type NoIncludes = Readonly<Record<never, never>>

/** Include paths a read route accepts. Every ancestor of a path must be listed too. */
export interface EntityIncludeAllowlist {
  readonly list?: readonly string[]
  readonly detail?: readonly string[]
}

/**
 * The work an include tree may do, counted across the whole tree of one request. Exceeding any limit fails the read
 * closed; it never truncates or degrades.
 */
export interface IncludeBudget {
  /** Longest include path, counted in relations (`author.organization` is 2). */
  readonly maxDepth: number
  /** Relations (tree nodes) one request may include. */
  readonly maxRelations: number
  /** Batched lookups (one per key chunk and result page) one request may run across the tree. */
  readonly maxQueries: number
  /** Related rows one parent row may have through a one-to-many relation. */
  readonly maxFanout: number
  /** Related rows one request may read across the tree; every row the repository returns counts. */
  readonly maxRows: number
  /**
   * Sibling relations of one level read at the same time, at most this many. 1 (the default) reads them one after another, as
   * before. More only helps over a pool with spare connections: inside one transaction the statements still run in turn.
   * The query and row budgets above hold exactly either way.
   */
  readonly concurrency: number
  /**
   * Parent keys in one `in` lookup. The default and the ceiling are the repository's own `in` limit (100), so a lookup is never
   * refused by the repository; a lower value sends smaller statements (a database with a low bound-parameter limit, such as D1,
   * needs room beside the keys) and more of them, each counted against `maxQueries`.
   */
  readonly keysPerQuery: number
  /** Related rows one lookup page reads. The default and the ceiling are the repository's largest page (100); lower sends smaller pages and more of them, each counted against `maxQueries`. */
  readonly pageSize: number
}

/** Keys per `in` lookup, and the largest page of one lookup: the repository's own limits, so a lookup is never refused by it. They are the default and the ceiling of the `keysPerQuery` and `pageSize` include limits. */
export const INCLUDE_KEYS_PER_QUERY = 100
export const INCLUDE_PAGE_SIZE = 100

export const DEFAULT_INCLUDE_BUDGET: IncludeBudget = Object.freeze({ maxDepth: 2, maxRelations: 5, maxQueries: 8, maxFanout: 50, maxRows: 500, concurrency: 1, keysPerQuery: INCLUDE_KEYS_PER_QUERY, pageSize: INCLUDE_PAGE_SIZE })

/** Ceilings no entity may raise a budget above. */
export const MAX_INCLUDE_BUDGET: IncludeBudget = Object.freeze({ maxDepth: 4, maxRelations: 16, maxQueries: 32, maxFanout: 1000, maxRows: 10_000, concurrency: 8, keysPerQuery: INCLUDE_KEYS_PER_QUERY, pageSize: INCLUDE_PAGE_SIZE })


const BUDGET_KEYS = Object.keys(DEFAULT_INCLUDE_BUDGET) as (keyof IncludeBudget)[]
const RELATION_KINDS: ReadonlySet<string> = new Set(["one-to-one", "many-to-one", "one-to-many"])
const RELATION_NAME = /^[a-z][a-zA-Z0-9]{0,63}$/
const INCLUDE_PATH = /^[a-z][a-zA-Z0-9]{0,63}(?:\.[a-z][a-zA-Z0-9]{0,63})*$/
const MAX_INCLUDE_PATH_DEPTH = MAX_INCLUDE_BUDGET.maxDepth
const MAX_ALLOWLIST_PATHS = 64

/** Strict, frozen include budget: absent keys take the defaults, unknown keys, non-positive values and values above the ceilings are refused. */
export function compileIncludeBudget(entityName: string, limits?: Partial<IncludeBudget>): IncludeBudget {
  if (limits === undefined) return DEFAULT_INCLUDE_BUDGET
  if (limits === null || typeof limits !== "object" || Array.isArray(limits)) throw new ConfigurationError(`Entity "${entityName}" has an includeLimits value that is not an object. Fix: declare includeLimits as an object of positive integers.`)
  const budget: Record<string, number> = { ...DEFAULT_INCLUDE_BUDGET }
  for (const [key, value] of Object.entries(limits)) {
    if (!(BUDGET_KEYS as readonly string[]).includes(key)) throw new ConfigurationError(`Entity "${entityName}" declares unknown include limit "${key}". Fix: use only the limits the framework defines (maxDepth and the other include budget keys).`)
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || (value) <= 0) throw new ConfigurationError(`Entity "${entityName}" include limit "${key}" is not a positive integer. Fix: set it to a whole number of at least 1.`)
    if ((value) > MAX_INCLUDE_BUDGET[key as keyof IncludeBudget]) throw new ConfigurationError(`Entity "${entityName}" include limit ${key} exceeds the maximum of ${MAX_INCLUDE_BUDGET[key as keyof IncludeBudget]}. Fix: set it to the maximum or lower.`)
    budget[key] = value
  }
  return Object.freeze(budget as unknown as IncludeBudget)
}

/**
 * Definition-time checks that need no other entity: names, kinds, the local key, the allowlist grammar and its
 * ancestor closure. Whether a path really resolves (targets, target keys, depth) is checked when targets can be
 * resolved, by `resolveIncludeAllowlist`.
 */
export function validateRelationDeclarations(args: {
  readonly entityName: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly relations: unknown
  readonly includes: unknown
  readonly includeLimits: unknown
  readonly routes: { readonly list: boolean; readonly detail: boolean }
}): void {
  const { entityName, fields } = args
  const relations = args.relations
  if (relations !== undefined) {
    if (relations === null || typeof relations !== "object" || Array.isArray(relations)) throw new ConfigurationError(`Entity "${entityName}" has a relations declaration that is not an object. Fix: declare relations as an object keyed by relation name.`)
    for (const [name, relation] of Object.entries(relations)) {
      if (!RELATION_NAME.test(name)) throw new ConfigurationError(`Entity "${entityName}" has an invalid relation name "${name}". Fix: use a name that starts with a letter and contains letters and digits.`)
      if (Object.hasOwn(fields, name)) throw new ConfigurationError(`Entity "${entityName}" relation "${name}" collides with a field of the same name, so a read would be ambiguous. Fix: rename the relation or the field.`)
      if (relation === null || typeof relation !== "object" || Array.isArray(relation)) throw new ConfigurationError(`Entity "${entityName}" relation "${name}" is not a relation object. Fix: declare it as { kind, target, localKey, targetKey }.`)
      const candidate = relation as Partial<EntityRelationInput>
      const unknown = Object.keys(relation).filter((key) => !["kind", "target", "localKey", "targetKey"].includes(key))
      if (unknown.length > 0) throw new ConfigurationError(`Entity "${entityName}" relation "${name}" has unknown key(s): ${unknown.join(", ")}. Fix: use only kind, target, localKey and targetKey.`)
      if (typeof candidate.kind !== "string" || !RELATION_KINDS.has(candidate.kind)) throw new ConfigurationError(`Entity "${entityName}" relation "${name}" has an unknown kind. Fix: use one or many.`)
      if (typeof candidate.target !== "function") throw new ConfigurationError(`Entity "${entityName}" relation "${name}" target must be a function returning an entity definition.`)
      if (typeof candidate.localKey !== "string" || !Object.hasOwn(fields, candidate.localKey)) throw new ConfigurationError(`Entity "${entityName}" relation "${name}" references unknown local key "${String(candidate.localKey)}". Fix: set localKey to a field of this entity.`)
      if (typeof candidate.targetKey !== "string" || candidate.targetKey.trim() === "") throw new ConfigurationError(`Entity "${entityName}" relation "${name}" has no usable target key. Fix: set targetKey to a field name of the target entity.`)
    }
  }
  if (args.includeLimits !== undefined) compileIncludeBudget(entityName, args.includeLimits as Partial<IncludeBudget>)
  const includes = args.includes
  if (includes === undefined) return
  if (includes === null || typeof includes !== "object" || Array.isArray(includes)) throw new ConfigurationError(`Entity "${entityName}" has an includes declaration that is not an object. Fix: declare includes as { list?: [paths], detail?: [paths] }.`)
  const declared = new Set(Object.keys((relations ?? {})))
  for (const [route, paths] of Object.entries(includes)) {
    if (route !== "list" && route !== "detail") throw new ConfigurationError(`Entity "${entityName}" declares includes for unknown route "${route}". Fix: use list or detail.`)
    if (paths === undefined) continue
    if (!Array.isArray(paths) || paths.length > MAX_ALLOWLIST_PATHS) throw new ConfigurationError(`Entity "${entityName}" includes.${route} must be an array of at most ${MAX_ALLOWLIST_PATHS} paths.`)
    if (!args.routes[route]) throw new ConfigurationError(`Entity "${entityName}" declares includes for the "${route}" route, which is disabled, so they would never apply. Fix: enable the route or remove the includes.`)
    const listed = new Set<string>()
    for (const path of paths) {
      if (typeof path !== "string" || !INCLUDE_PATH.test(path) || path.split(".").length > MAX_INCLUDE_PATH_DEPTH) throw new ConfigurationError(`Entity "${entityName}" includes.${route} has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".`)
      if (listed.has(path)) throw new ConfigurationError(`Entity "${entityName}" includes.${route} lists "${path}" twice. Fix: list each path once.`)
      listed.add(path)
    }
    for (const path of listed) {
      const segments = path.split(".")
      if (!declared.has(segments[0]!)) throw new ConfigurationError(`Entity "${entityName}" includes.${route} path "${path}" names a relation the entity does not declare. Fix: declare the relation, or correct the path.`)
      for (let length = 1; length < segments.length; length += 1) {
        const ancestor = segments.slice(0, length).join(".")
        if (!listed.has(ancestor)) throw new ConfigurationError(`Entity "${entityName}" includes.${route} lists "${path}" without its ancestor "${ancestor}", so its parent would not be loaded. Fix: list "${ancestor}" before it.`)
      }
    }
  }
}
