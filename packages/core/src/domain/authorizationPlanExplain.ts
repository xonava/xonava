import { assertVerifiedAbacBundle } from "./abacBundleIntegrity"
import { evaluateAbacActionForCollection } from "./abacDecision"
import { buildCollectionAccessPredicate, buildScopeFromPolicies, policiesForAction } from "./abacReadScope"
import { FIELD_READ_DEFAULT_KEY, resolveFieldReadOverrides, type FieldReadOverride } from "./fieldAccess"
import type { PredicateNode } from "./predicate"
import { isAlwaysFalse, isAlwaysTrue, simplifyPredicate } from "./predicateSimplifier"
import type { AbacPolicyBundle, NormalizedAbacPolicy } from "./abacTypes"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"

/**
 * One restriction the repository plan applies, attributed to the policies that produced it.
 * - `structural-scope`: the framework's structural (tenant) predicate; no policy produced it.
 * - `default-deny`: rows admitted by no allow policy are excluded; no policy produced it.
 * - `scope-grant` / `scope-deny`: a policy whose removal changes the simplified row scope, so it shapes the predicate.
 *   A policy that changes nothing (shadowed by a higher tier, statically false, or a duplicate of another policy) is
 *   not listed.
 * - `field`: a field the read plan omits or masks. `field` is `FIELD_READ_DEFAULT_KEY` (`"*"`) for the default mode
 *   that applies to every field no allow read-allowlist names. `policyIds` lists every policy at the deciding priority
 *   that imposes the same mode.
 */
export type AuthorizationRestriction =
  | { readonly kind: "structural-scope"; readonly policyIds: readonly []; readonly predicate: PredicateNode }
  | { readonly kind: "default-deny"; readonly policyIds: readonly [] }
  | { readonly kind: "scope-grant" | "scope-deny"; readonly policyIds: readonly string[]; readonly priority: number; readonly predicate: PredicateNode }
  | { readonly kind: "field"; readonly field: string; readonly mode: Exclude<FieldReadOverride, "allow">; readonly priority: number; readonly policyIds: readonly string[] }

/**
 * The field read plan. `static` is the same plan `projectResponseRecord` applies to every row: the policies that
 * govern field reads have conditions that hold for every row. `row-dependent` is returned when a field read policy
 * has a row condition, because the plan then differs per row and no single plan describes the collection; its
 * policies are listed instead of guessing a plan.
 */
export type AuthorizationFieldPlan =
  | { readonly kind: "static"; readonly overrides: Readonly<Record<string, FieldReadOverride>> }
  | { readonly kind: "row-dependent"; readonly policyIds: readonly string[] }

export type AuthorizationPlanExplanation =
  | {
      readonly allowed: false
      readonly moduleKey: string
      readonly action: string
      /** The reason code enforcement's `assertCollectionAction` refuses with. */
      readonly refusal: string
      readonly inactivePolicyIds: readonly string[]
    }
  | {
      readonly allowed: true
      readonly moduleKey: string
      readonly action: string
      /** The predicate the repository receives for the collection: the structural scope ANDed with the ABAC action scope. */
      readonly predicate: PredicateNode
      readonly allowedFields: AuthorizationFieldPlan
      readonly restrictions: readonly AuthorizationRestriction[]
      readonly inactivePolicyIds: readonly string[]
    }

export interface ExplainAuthorizationPlanArgs {
  readonly bundle: AbacPolicyBundle
  /** The collection action to plan, e.g. `read`. */
  readonly action: string
  /**
   * The framework's structural (tenant) predicate that the repository ANDs with the ABAC scope. Framework-built, never
   * caller input. Omit it when the repository adds no structural scope.
   */
  readonly structuralScope?: PredicateNode
}

/**
 * Explains the repository plan of a collection operation without executing anything: the normalized predicate the
 * repository would receive, the field read plan, and which policy produced each restriction.
 *
 * The predicate and the refusal come from the same functions enforcement uses (`evaluateAbacActionForCollection`
 * and `buildCollectionAccessPredicate`), so `allowed: false` with `refusal` matches what `assertCollectionAction`
 * throws. Attribution re-runs those functions on subsets of the bundle's policies, so it cannot drift from them.
 *
 * Field projection: the field read plan is always built from the `read` policies, whatever `action` is. Enforcement
 * projects every record a collection operation returns through `resolveFieldReadOverrides` (the authorized repository's
 * `redact`, and `committedRecord` for create, update and delete results), so write results are masked by read policies
 * too.
 *
 * The result contains policy conditions and identifiers: show it to operators and tests, never to the caller being
 * authorized. Each call verifies the bundle, so a raw, forged or re-serialized bundle is rejected.
 */
export function explainAuthorizationPlan(args: ExplainAuthorizationPlanArgs): AuthorizationPlanExplanation {
  assertVerifiedAbacBundle(args.bundle)
  const { bundle, action } = args
  const inactivePolicyIds = [...(bundle.inactivePolicyIds ?? [])]

  const decision = evaluateAbacActionForCollection({ bundle, action })
  if (!decision.allowed) {
    return cloneAndFreezeDefinition({
      allowed: false as const,
      moduleKey: bundle.moduleKey,
      action,
      refusal: decision.reasonCode,
      inactivePolicyIds,
    })
  }

  const relevant = policiesForAction(bundle, action)
  const fields = fieldPlan(bundle)
  const restrictions: AuthorizationRestriction[] = []
  if (args.structuralScope) restrictions.push({ kind: "structural-scope", policyIds: [], predicate: args.structuralScope })
  restrictions.push(...scopeRestrictions(bundle, relevant))
  // Only a deny-by-default bundle excludes rows that no allow policy admits. Verification rejects any other default today.
  if (bundle.defaultEffect === "deny") restrictions.push({ kind: "default-deny", policyIds: [] })
  if (fields.kind === "static") restrictions.push(...fieldRestrictions(fields.overrides, fields.active, bundle.moduleKey))

  return cloneAndFreezeDefinition({
    allowed: true as const,
    moduleKey: bundle.moduleKey,
    action,
    predicate: buildCollectionAccessPredicate({
      ...(args.structuralScope !== undefined ? { structuralScope: args.structuralScope } : {}),
      actionScope: decision.scope,
    }),
    allowedFields: fields.plan,
    restrictions,
    inactivePolicyIds,
  })
}

/** Field-read policies that can take effect (statically false ones never do), and the plan they yield. */
function fieldPlan(bundle: AbacPolicyBundle): { kind: "static"; plan: AuthorizationFieldPlan; overrides: Record<string, FieldReadOverride>; active: NormalizedAbacPolicy[] } | { kind: "row-dependent"; plan: AuthorizationFieldPlan } {
  const readPolicies = bundle.policies.filter(
    (policy) => policy.moduleKey === bundle.moduleKey && policy.payload.actions.includes("read") && policy.payload.fieldAccess?.read !== undefined,
  )
  const active = readPolicies.filter((policy) => !isAlwaysFalse(simplifyPredicate(policy.compiledConditions)))
  const conditional = active.filter((policy) => !isAlwaysTrue(simplifyPredicate(policy.compiledConditions)))
  if (conditional.length > 0) {
    return {
      kind: "row-dependent",
      plan: { kind: "row-dependent", policyIds: [...new Set(conditional.map((policy) => policy.source.policyId))] },
    }
  }
  // Every active field policy holds for every row, so resolving them against an empty record yields the plan that
  // applies to each row (the same resolution projection uses per row).
  const overrides = resolveFieldReadOverrides({ policies: active, moduleKey: bundle.moduleKey, record: {} })
  return { kind: "static", plan: { kind: "static", overrides }, overrides, active }
}

/**
 * Scope conjuncts that shape the predicate. Policies are grouped by identical effect, priority and simplified
 * condition, since a duplicate changes nothing on its own. A group is a restriction when removing all its members
 * changes the simplified scope, and then lists every member's policy ID. A statically false policy, or one shadowed by
 * a higher tier, changes nothing and is not listed.
 */
function scopeRestrictions(bundle: AbacPolicyBundle, relevant: readonly NormalizedAbacPolicy[]): AuthorizationRestriction[] {
  const scopeOf = (policies: readonly NormalizedAbacPolicy[]) => JSON.stringify(simplifyPredicate(buildScopeFromPolicies(policies, bundle.defaultEffect)))
  const full = scopeOf(relevant)
  const groups = new Map<string, number[]>()
  relevant.forEach((policy, index) => {
    if (isAlwaysFalse(simplifyPredicate(policy.compiledConditions))) return
    const key = JSON.stringify([policy.effect, policy.priority, simplifyPredicate(policy.compiledConditions)])
    groups.set(key, [...(groups.get(key) ?? []), index])
  })
  // Groups were created in policy order, so the restrictions come out in that order too.
  const restrictions: AuthorizationRestriction[] = []
  for (const members of groups.values()) {
    const removed = new Set(members)
    if (scopeOf(relevant.filter((_, index) => !removed.has(index))) === full) continue
    const first = relevant[members[0]!]!
    restrictions.push({
      kind: first.effect === "allow" ? "scope-grant" : "scope-deny",
      policyIds: members.map((index) => relevant[index]!.source.policyId),
      priority: first.priority,
      predicate: first.compiledConditions,
    })
  }
  return restrictions
}

/**
 * Field restrictions of the resolved plan. Each restricted key is attributed to the policies whose own plan imposes
 * the same mode at the deciding (highest restricting) priority, so a shadowed lower-priority policy is not listed.
 */
function fieldRestrictions(overrides: Record<string, FieldReadOverride>, active: NormalizedAbacPolicy[], moduleKey: string): AuthorizationRestriction[] {
  const solo = new Map(active.map((policy) => [policy, resolveFieldReadOverrides({ policies: [policy], moduleKey, record: {} })] as const))
  // Mirrors projection: a key the plan does not name takes the default mode, and an unnamed default is allow.
  const modeIn = (plan: Record<string, FieldReadOverride>, field: string): FieldReadOverride =>
    Object.hasOwn(plan, field) ? plan[field]! : (plan[FIELD_READ_DEFAULT_KEY] ?? "allow")

  const restrictions: AuthorizationRestriction[] = []
  for (const field of Object.keys(overrides)) {
    const mode = overrides[field]!
    if (mode === "allow") continue
    const restricting = active.filter((policy) => modeIn(solo.get(policy)!, field) !== "allow")
    if (restricting.length === 0) continue
    const priority = Math.max(...restricting.map((policy) => policy.priority))
    const producers = restricting.filter((policy) => policy.priority === priority && modeIn(solo.get(policy)!, field) === mode)
    restrictions.push({
      kind: "field",
      field,
      mode,
      priority,
      policyIds: [...new Set(producers.map((policy) => policy.source.policyId))],
    })
  }
  return restrictions
}
