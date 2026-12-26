import { ConfigurationError, ValidationError } from "../domain/errors"
import type { FieldDescriptor } from "../persistence/provider"
import { isCompiledEntityDefinition } from "./compileEntity"
import { compileIncludeBudget, type EntityRelationInput, type IncludeBudget, type RelationKind, type RelationTargetDefinition } from "./relations"

/** One relation of a resolved include tree. Immutable data: executing it never consults the entity definitions again. */
export interface IncludeNode {
  /** The relation name, which is also the property the included rows are attached under. */
  readonly name: string
  /** Dotted path from the root entity (`author.organization`). */
  readonly path: string
  readonly kind: RelationKind
  readonly localKey: string
  readonly targetKey: string
  readonly target: RelationTargetDefinition
  readonly children: readonly IncludeNode[]
}

export type IncludeRoute = "list" | "detail"

/** A validated include request: every path is allowlisted for the route and the whole tree is within the entity's budget. */
export interface IncludePlan {
  readonly root: RelationTargetDefinition
  readonly route: IncludeRoute
  readonly nodes: readonly IncludeNode[]
  /** Every path of the tree, ancestors included, sorted. */
  readonly paths: readonly string[]
  readonly relationCount: number
  readonly depth: number
  readonly budget: IncludeBudget
}

export const MAX_INCLUDE_PARAMETER_BYTES = 512
export const MAX_INCLUDE_PARAMETER_PATHS = 16
const INCLUDE_PATH = /^[a-z][a-zA-Z0-9]{0,63}(?:\.[a-z][a-zA-Z0-9]{0,63})*$/
const encoder = new TextEncoder()

/**
 * Parses the `include` query parameter: a comma-separated list of dotted relation paths. Strict: no empty value, no
 * empty or duplicate item, no whitespace, nothing outside the path grammar. Whether a path is allowed is decided by
 * `resolveIncludePlan`.
 */
export function parseIncludeParameter(raw: string): readonly string[] {
  if (typeof raw !== "string" || raw.length === 0) throw new ValidationError("include must not be empty")
  if (encoder.encode(raw).byteLength > MAX_INCLUDE_PARAMETER_BYTES) throw new ValidationError("include exceeds the maximum length")
  const paths = raw.split(",")
  if (paths.length > MAX_INCLUDE_PARAMETER_PATHS) throw new ValidationError("include lists too many paths")
  const seen = new Set<string>()
  for (const path of paths) {
    if (!INCLUDE_PATH.test(path)) throw new ValidationError("include must be a comma-separated list of relation paths")
    if (seen.has(path)) throw new ValidationError("include lists a path twice")
    seen.add(path)
  }
  return Object.freeze(paths)
}

type ResolvedStep = Omit<IncludeNode, "children">

/** Field types whose stored values are compared as the same kind of key (a key is never coerced across kinds). */
function keyKind(field: FieldDescriptor): string {
  if (field.type === "string" || field.type === "uuid" || field.type === "enum") return "text"
  if (field.type === "number" || field.type === "integer") return "number"
  return field.type
}

const KEY_FIELD_TYPES: ReadonlySet<string> = new Set(["text", "number", "datetime", "date", "boolean"])

function resolveStep(owner: RelationTargetDefinition, name: string, path: string): ResolvedStep {
  const relations = (owner.relations ?? {}) as Readonly<Record<string, EntityRelationInput>>
  if (!Object.hasOwn(relations, name)) throw new ConfigurationError(`Entity "${owner.entity.name}" has no relation "${name}" (path "${path}"). Fix: declare the relation, or correct the include path.`)
  const relation = relations[name]!
  const target = relation.target()
  if (!isCompiledEntityDefinition(target)) throw new ConfigurationError(`Relation "${path}" of entity "${owner.entity.name}" must target a compiled entity definition.`)
  const targetFields = target.entity.fields as Readonly<Record<string, FieldDescriptor>>
  const ownerFields = owner.entity.fields as Readonly<Record<string, FieldDescriptor>>
  if (!Object.hasOwn(targetFields, relation.targetKey)) throw new ConfigurationError(`Relation "${path}" of entity "${owner.entity.name}" references unknown target key "${relation.targetKey}" on entity "${target.entity.name}". Fix: set targetKey to a field of the target entity.`)
  const local = ownerFields[relation.localKey]!
  const remote = targetFields[relation.targetKey]!
  if (keyKind(local) !== keyKind(remote) || !KEY_FIELD_TYPES.has(keyKind(local))) {
    throw new ConfigurationError(`Relation "${path}" of entity "${owner.entity.name}" joins fields of incompatible types (${local.type} and ${remote.type}); a key is never coerced. Fix: give both fields the same type.`)
  }
  return { name, path, kind: relation.kind, localKey: relation.localKey, targetKey: relation.targetKey, target }
}

interface ResolvedAllowlist {
  readonly steps: ReadonlyMap<string, ResolvedStep>
}

const allowlists = new WeakMap<object, { list?: ResolvedAllowlist; detail?: ResolvedAllowlist }>()

/**
 * Resolves every allowlisted path of a route against the entity graph: relation names, targets, key fields and key
 * types, and the entity's depth limit. It throws `ConfigurationError` for a path that cannot be served, so CRUD() and
 * OpenAPI generation refuse a bad declaration at startup instead of at the first request. The result is cached.
 */
export function resolveIncludeAllowlist(definition: RelationTargetDefinition, route: IncludeRoute, budget: IncludeBudget = compileIncludeBudget(definition.entity.name, definition.includeLimits)): ResolvedAllowlist {
  const paths = definition.includes?.[route] ?? []
  // Before the remembered result: another application may resolve the same definition with a lower limit.
  for (const path of paths) if (path.split(".").length > budget.maxDepth) throw new ConfigurationError(`Entity "${definition.entity.name}" include path "${path}" is deeper than its include limit maxDepth (${budget.maxDepth}). Fix: shorten the path, or raise includeLimits.maxDepth.`)
  const cached = allowlists.get(definition)?.[route]
  if (cached) return cached
  const steps = new Map<string, ResolvedStep>()
  // Ancestors are listed before their descendants only by chance; resolve shortest paths first.
  const ordered = [...paths].sort((a, b) => a.split(".").length - b.split(".").length || (a < b ? -1 : 1))
  for (const path of ordered) {
    const segments = path.split(".")
    let owner: RelationTargetDefinition = definition
    for (let index = 0; index < segments.length - 1; index += 1) {
      const parent = steps.get(segments.slice(0, index + 1).join("."))
      if (!parent) throw new ConfigurationError(`Entity "${definition.entity.name}" include path "${path}" lists no ancestor, so its parent would not be loaded. Fix: list every ancestor path before it.`)
      owner = parent.target
    }
    steps.set(path, resolveStep(owner, segments[segments.length - 1]!, path))
  }
  const resolved: ResolvedAllowlist = Object.freeze({ steps })
  const entry = allowlists.get(definition) ?? {}
  allowlists.set(definition, { ...entry, [route]: resolved })
  return resolved
}

/**
 * The entities an allowlist reads: the distinct targets of every allowlisted path. CRUD() checks each of them once at
 * startup (read routes enabled, no representation hooks) and OpenAPI generation documents them.
 */
export function includeTargets(definition: RelationTargetDefinition, route: IncludeRoute, budget?: IncludeBudget): readonly RelationTargetDefinition[] {
  return [...new Set([...resolveIncludeAllowlist(definition, route, budget).steps.values()].map((step) => step.target))]
}

/**
 * Validates a requested include set against the route's allowlist and the entity's budget and returns the tree.
 * A path outside the allowlist, or a tree over `maxRelations`/`maxDepth`, is a `ValidationError`: the request fails
 * and nothing is read. Ancestors of a requested path are part of the tree whether or not they were requested.
 */
export function resolveIncludePlan(definition: RelationTargetDefinition, route: IncludeRoute, requested: readonly string[], budget: IncludeBudget = compileIncludeBudget(definition.entity.name, definition.includeLimits)): IncludePlan {
  const allowlist = resolveIncludeAllowlist(definition, route, budget)
  const wanted = new Set<string>()
  let depth = 0
  for (const path of requested) {
    if (!allowlist.steps.has(path)) throw new ValidationError("include contains a relation that is not available on this route")
    const segments = path.split(".")
    depth = Math.max(depth, segments.length)
    for (let length = 1; length <= segments.length; length += 1) wanted.add(segments.slice(0, length).join("."))
  }
  if (depth > budget.maxDepth) throw new ValidationError("include exceeds the maximum depth")
  if (wanted.size > budget.maxRelations) throw new ValidationError("include exceeds the maximum number of relations")
  const build = (prefix: string | undefined): IncludeNode[] => [...wanted]
    .filter((path) => {
      const index = path.lastIndexOf(".")
      return prefix === undefined ? index === -1 : index !== -1 && path.slice(0, index) === prefix
    })
    .sort()
    .map((path) => {
      const step = allowlist.steps.get(path)!
      return Object.freeze({ ...step, children: Object.freeze(build(path)) })
    })
  return Object.freeze({
    root: definition,
    route,
    nodes: Object.freeze(build(undefined)),
    paths: Object.freeze([...wanted].sort()),
    relationCount: wanted.size,
    depth,
    budget,
  })
}
