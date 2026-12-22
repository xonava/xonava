/**
 * Which of a verified bundle's policies a decision has to look at: by module, action or capability, and then by the
 * equality each policy's condition tests first.
 *
 * Skipping a policy by equality is sound only because all of this holds: the equality is the first condition the
 * interpreter reaches (leftmost through `and` groups), and the record holds a plain primitive of the same kind with another
 * value. The policy is then FALSE (not UNKNOWN: it can neither claim its tier nor deny), and the interpreter would have
 * stopped there without reading anything else, so decisions, evidence and errors are unchanged. A NULL, absent or
 * other-kind value is UNKNOWN and keeps the policy; a Date, bigint, structured value or accessor keeps it too.
 */
import type { PredicateNode } from "./predicate"
import type { NormalizedAbacPolicy } from "./abacTypes"
import { isVerifiedPolicyList } from "./abacBundleIntegrity"
import { resolveTieredDecision, type TierDecision } from "./abacTierDecision"

/** Shorter lists are scanned: the index would cost as much as the closures it skips. */
export const MIN_INDEXED_POLICIES = 16

type Constant = string | number | boolean

/** The equality a tree's evaluation starts with, if it starts with one; a FALSE there makes the whole tree FALSE. */
export function leadingEquality(predicate: PredicateNode): { field: string; value: Constant } | undefined {
  let node = predicate
  while (node.kind === "and" && node.filters.length > 0) node = node.filters[0]!
  if (node.kind !== "condition" || node.op !== "eq" || typeof node.field !== "string") return undefined
  const value = node.value
  if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && !Number.isNaN(value))) return { field: node.field, value }
  return undefined
}

interface FieldIndex {
  readonly all: number[]
  readonly byKind: Map<string, { readonly all: number[]; readonly byValue: Map<Constant, number[]> }>
}

interface Index {
  readonly unindexed: readonly number[]
  readonly fields: ReadonlyArray<readonly [string, FieldIndex]>
}

const indexes = new WeakMap<readonly NormalizedAbacPolicy[], Index | null>()

function buildIndex(policies: readonly NormalizedAbacPolicy[]): Index | null {
  const unindexed: number[] = []
  const fields = new Map<string, FieldIndex>()
  policies.forEach((policy, position) => {
    const equality = leadingEquality(policy.compiledConditions)
    if (equality === undefined) {
      unindexed.push(position)
      return
    }
    let field = fields.get(equality.field)
    if (!field) fields.set(equality.field, field = { all: [], byKind: new Map() })
    field.all.push(position)
    let kind = field.byKind.get(typeof equality.value)
    if (!kind) field.byKind.set(typeof equality.value, kind = { all: [], byValue: new Map() })
    kind.all.push(position)
    const bucket = kind.byValue.get(equality.value)
    if (bucket) bucket.push(position)
    else kind.byValue.set(equality.value, [position])
  })
  // Worth it only when some value of some field rules policies out.
  const separates = [...fields.values()].some((field) => [...field.byKind.values()].some((kind) => kind.byValue.size > 1))
  return separates ? { unindexed, fields: [...fields] } : null
}

/**
 * The positions (ascending) of the policies that can be anything but FALSE for `record`, or undefined for "all of them".
 * Only a frozen list of one verified bundle's policies is indexed; the caller vouches for that by passing `indexable`.
 */
function positions(policies: readonly NormalizedAbacPolicy[], record: Readonly<Record<string, unknown>>): number[] | undefined {
  let index = indexes.get(policies)
  if (index === undefined) indexes.set(policies, index = buildIndex(policies))
  if (index === null || typeof record !== "object" || record === null) return undefined
  const found = index.unindexed.slice()
  for (const [name, field] of index.fields) {
    const descriptor = Object.getOwnPropertyDescriptor(record, name)
    // A getter is code: it is read only by the conditions themselves, in their order.
    if (descriptor !== undefined && !("value" in descriptor)) return undefined
    const actual: unknown = descriptor?.value
    const own = typeof actual === "string" || typeof actual === "boolean" || (typeof actual === "number" && !Number.isNaN(actual))
      ? field.byKind.get(typeof actual)
      : undefined
    if (own === undefined) {
      for (const position of field.all) found.push(position)
      continue
    }
    const bucket = own.byValue.get(actual as Constant)
    if (bucket) for (const position of bucket) found.push(position)
    for (const kind of field.byKind.values()) if (kind !== own) for (const position of kind.all) found.push(position)
  }
  return found.sort((left, right) => left - right)
}

/** The lists this module (or fieldAccess) derived from a verified bundle: frozen, and holding that bundle's policies. */
const indexable = new WeakSet<readonly NormalizedAbacPolicy[]>()

export function markIndexable(policies: readonly NormalizedAbacPolicy[]): void {
  indexable.add(policies)
}

/** The positions in `policies` a decision about `record` has to evaluate; undefined means all. */
export function candidatePositions(policies: readonly NormalizedAbacPolicy[], record: Readonly<Record<string, unknown>>): number[] | undefined {
  return policies.length < MIN_INDEXED_POLICIES || !indexable.has(policies) ? undefined : positions(policies, record)
}

export function candidatePolicies(policies: readonly NormalizedAbacPolicy[], record: Readonly<Record<string, unknown>>): readonly NormalizedAbacPolicy[] {
  const found = candidatePositions(policies, record)
  return found === undefined ? policies : found.map((position) => policies[position]!)
}

/**
 * `resolveTieredDecision` over the policies that can match `record`. A policy the index leaves out is FALSE, so it changes
 * nothing but this: with relevant policies and no candidate, no policy matched.
 */
export function resolveRecordDecision(
  relevant: readonly NormalizedAbacPolicy[],
  record: Readonly<Record<string, unknown>>,
  matches: (policy: NormalizedAbacPolicy) => boolean | null,
  defaultEffect: "allow" | "deny",
): TierDecision<NormalizedAbacPolicy> {
  const candidates = candidatePolicies(relevant, record)
  if (candidates.length === 0 && relevant.length > 0) {
    return { allowed: defaultEffect === "allow", reason: "NO_POLICY_MATCHED", matchedPolicies: [], decidingPolicies: [] }
  }
  return resolveTieredDecision({ policies: candidates, getPriority: (p) => p.priority, getEffect: (p) => p.effect, matches, defaultEffect })
}

type Target = "actions" | "capabilities"

const selections = new WeakMap<object, Map<string, readonly NormalizedAbacPolicy[]>>()
const NONE: readonly NormalizedAbacPolicy[] = Object.freeze([])

/**
 * The policies of `moduleKey` that name `key` as an action or capability, in bundle order. For the frozen list of a
 * verified bundle they are grouped once; only names a policy uses are remembered, so unknown names cannot grow the cache.
 * Any other list is filtered every time.
 */
export function policiesNaming(policies: readonly NormalizedAbacPolicy[], moduleKey: string, target: Target, key: string): readonly NormalizedAbacPolicy[] {
  // A short list is scanned: grouping it would cost a bundle built for one request more than it saves.
  if (policies.length < MIN_INDEXED_POLICIES || !isVerifiedPolicyList(policies)) {
    return policies.filter((policy) => policy.moduleKey === moduleKey && policy.payload[target].includes(key))
  }
  let grouped = selections.get(policies)
  if (!grouped) selections.set(policies, grouped = group(policies))
  return grouped.get(JSON.stringify([moduleKey, target, key])) ?? NONE
}

function group(policies: readonly NormalizedAbacPolicy[]): Map<string, readonly NormalizedAbacPolicy[]> {
  const grouped = new Map<string, NormalizedAbacPolicy[]>()
  for (const policy of policies) {
    for (const target of ["actions", "capabilities"] as const) {
      for (const name of new Set(policy.payload[target])) {
        const id = JSON.stringify([policy.moduleKey, target, name])
        const list = grouped.get(id)
        if (list) list.push(policy)
        else grouped.set(id, [policy])
      }
    }
  }
  for (const list of grouped.values()) {
    Object.freeze(list)
    indexable.add(list)
  }
  return grouped
}
