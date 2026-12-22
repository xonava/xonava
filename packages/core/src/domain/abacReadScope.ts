import { Predicate, type PredicateNode } from "./predicate"
import { buildTieredPolicyOutcome } from "./policyTierResolver"
import type { AbacPolicyBundle, AbacReadScope, NormalizedAbacPolicy } from "./abacTypes"
import { assertVerifiedAbacBundle, isVerifiedAbacBundle } from "./abacBundleIntegrity"
import { markTrustedPredicate } from "./trustedPredicate"
import { freezePredicateTree } from "./freezePredicateTree"
import { policiesNaming } from "./policyIndex"

function combineOr(filters: PredicateNode[]): PredicateNode {
  if (filters.length === 0) return Predicate.alwaysFalse()
  const first = filters[0]
  return filters.length === 1 && first !== undefined ? first : Predicate.or(...filters)
}

function combineAnd(filters: PredicateNode[]): PredicateNode {
  if (filters.length === 0) return Predicate.alwaysTrue()
  const first = filters[0]
  return filters.length === 1 && first !== undefined ? first : Predicate.and(...filters)
}

/** Per verified bundle (deep-frozen, so it cannot change): the policies of an action and the scope built from them. */
const actionPolicies = new WeakMap<object, Map<string, readonly NormalizedAbacPolicy[]>>()
const actionScopes = new WeakMap<object, Map<string, PredicateNode>>()

function remember<T>(cache: WeakMap<object, Map<string, T>>, bundle: AbacPolicyBundle, action: string, compute: () => T): T {
  // Only a verified bundle is deep-frozen; any other bundle is recomputed every time, as before.
  if (!isVerifiedAbacBundle(bundle)) return compute()
  let byAction = cache.get(bundle)
  if (!byAction) cache.set(bundle, byAction = new Map())
  if (byAction.has(action)) return byAction.get(action)!
  const value = compute()
  byAction.set(action, value)
  return value
}

/** The bundle's policies that govern `action` in its module (computed once per verified bundle; do not mutate). */
export function policiesForAction(bundle: AbacPolicyBundle, action: string): readonly NormalizedAbacPolicy[] {
  // For a large verified bundle this is the indexed list itself, so record decisions skip policies by their first equality.
  return remember(actionPolicies, bundle, action, () => {
    const named = policiesNaming(bundle.policies, bundle.moduleKey, "actions", action)
    return Object.isFrozen(named) ? named : Object.freeze(named)
  })
}

/**
 * The tiered row scope of `policies`, before simplification. Shared by enforcement (`buildActionScope`) and the
 * authorization plan explanation, which re-runs it on subsets of the policies to attribute each conjunct.
 */
export function buildScopeFromPolicies(policies: readonly NormalizedAbacPolicy[], defaultEffect: AbacPolicyBundle["defaultEffect"]): PredicateNode {
  if (policies.length === 0) return defaultEffect === "allow" ? Predicate.alwaysTrue() : Predicate.alwaysFalse()
  return buildTieredPolicyOutcome({
    policies: policies.map((policy) => ({
      effect: policy.effect,
      priority: policy.priority,
      match: policy.compiledConditions,
    })),
    getPriority: (policy) => policy.priority,
    getEffect: (policy) => policy.effect,
    getMatch: (policy) => policy.match,
    ops: {
      alwaysTrue: () => Predicate.alwaysTrue(),
      alwaysFalse: () => Predicate.alwaysFalse(),
      and: combineAnd,
      or: combineOr,
      not: (expression) => Predicate.not(expression),
    },
  })
}

/**
 * The repository predicate of a collection read: the framework's structural (tenant) scope, the ABAC action scope and
 * an optional caller filter, ANDed in that order. Enforcement and the authorization plan explanation both build it here.
 */
export function buildCollectionAccessPredicate(args: {
  structuralScope?: PredicateNode
  actionScope?: PredicateNode
  extra?: PredicateNode
}): PredicateNode {
  const filters: PredicateNode[] = []
  if (args.structuralScope) filters.push(args.structuralScope)
  if (args.actionScope) filters.push(args.actionScope)
  if (args.extra) filters.push(args.extra)
  return Predicate.and(...filters)
}

export function buildActionScope(args: {
  bundle: AbacPolicyBundle
  action: string
}): AbacReadScope {
  assertVerifiedAbacBundle(args.bundle)
  const filter = remember(actionScopes, args.bundle, args.action, () => freezePredicateTree(buildScopeFromPolicies(policiesForAction(args.bundle, args.action), args.bundle.defaultEffect)))

  // A mandatory scope: query budgets validate it separately from caller filters.
  return { filter: markTrustedPredicate(filter), ...(args.bundle.cacheScopeKey !== undefined ? { cacheScopeKey: args.bundle.cacheScopeKey } : {}) }
}
