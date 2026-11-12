import { evaluateAbacActionForCollection, evaluateAbacRecordAction } from "./abacDecision"
import { resolveTieredDecision } from "./abacTierDecision"
import { enforceAbacWrite } from "./abacWrite"
import { evaluateWriteConditionTruth } from "./abacWriteMatch"
import { assertVerifiedAbacBundle } from "./abacBundleIntegrity"
import { evaluatePredicateTruth } from "./evaluatePredicate"
import { assertPolicyWritableFields, resolveFieldReadOverrides, type FieldReadOverride } from "./fieldAccess"
import { isAlwaysFalse, isAlwaysTrue, simplifyPredicate } from "./predicateSimplifier"
import { FrameworkCoreError } from "./errors"
import type { PredicateNode } from "./predicate"
import type { AbacPolicyBundle, NormalizedAbacPolicy } from "./abacTypes"

/**
 * How one relevant policy took part in a decision.
 * - `matched`: its condition is TRUE for the record.
 * - `unknown`: its condition is UNKNOWN (a NULL attribute); an unknown deny applies, an unknown allow grants nothing.
 * - `not-matched`: its condition is FALSE, so its tier was skipped.
 * - `shadowed`: a higher tier decided first, so it was never consulted.
 * - `unconditional` / `conditional` / `never`: collection decisions have no record; the policy's condition is
 *   always true, depends on the row, or is statically false.
 */
export type AbacPolicyOutcome = "matched" | "unknown" | "not-matched" | "shadowed" | "unconditional" | "conditional" | "never"

export interface AbacPolicyExplanation {
  readonly policyId: string
  readonly effect: "allow" | "deny"
  readonly priority: number
  readonly scopeType: string
  readonly scopeRefId?: string | null
  readonly outcome: AbacPolicyOutcome
  /** True for the policies that decided the result. */
  readonly deciding: boolean
  readonly conditions: PredicateNode
}

/** One evaluated decision. A write has one per image: the pre-image (`existing`) and the post-image (`record`). */
export interface AbacDecisionExplanation {
  readonly subject: "collection" | "record" | "pre-image" | "post-image"
  readonly allowed: boolean
  readonly reasonCode: string
  /** The tier that decided, when one did. */
  readonly priority?: number
  readonly policies: readonly AbacPolicyExplanation[]
}

export interface AbacExplanation {
  readonly moduleKey: string
  readonly action: string
  /** The verdict enforcement reaches for the same input. */
  readonly allowed: boolean
  /** Why enforcement refused, when it did: the reason code of the first refusing check. */
  readonly refusal?: string
  readonly decisions: readonly AbacDecisionExplanation[]
  /** The row filter a collection read applies. */
  readonly scope?: PredicateNode
  /** The field read plan for a record `read`. */
  readonly fieldRead?: Readonly<Record<string, FieldReadOverride>>
  /** Changed fields the field-write tier refuses, for a write. */
  readonly refusedFields?: readonly string[]
  /** IDs of valid policies left out of the bundle because they are inactive. */
  readonly inactivePolicyIds: readonly string[]
}

export interface ExplainAbacDecisionArgs {
  readonly bundle: AbacPolicyBundle
  readonly action: string
  /** The record to decide on. Omit it to explain the collection decision and scope of `action`. */
  readonly record?: Record<string, unknown>
  /**
   * Explain `action` as a write (create, update, delete or a business action) checked like `assertWrite`.
   * Defaults to true for every action except `read` when a record is given.
   */
  readonly write?: boolean
  /** The durable pre-image of an update; both images must permit the write. */
  readonly existing?: Record<string, unknown>
  /** Fields the write changes; defaults to every key of `record`. */
  readonly changedFields?: readonly string[]
}

const WRITE_REFUSAL_CODES = new Set(["FORBIDDEN", "VALIDATION_ERROR"])

/**
 * Explains an ABAC decision without enforcing it: which policies were relevant, how each one matched, which tier
 * decided, and the resulting scope, field plan or refused fields. The verdict always equals what enforcement decides
 * for the same input, because it is taken from the same decision functions. The explanation contains policy
 * conditions and identifiers: show it to operators and tests, never to the caller being authorized.
 */
export function explainAbacDecision(args: ExplainAbacDecisionArgs): AbacExplanation {
  assertVerifiedAbacBundle(args.bundle)
  const base = { moduleKey: args.bundle.moduleKey, action: args.action, inactivePolicyIds: Object.freeze([...(args.bundle.inactivePolicyIds ?? [])]) }
  const relevant = relevantPolicies(args.bundle, args.action)
  if (args.record === undefined) return freeze({ ...base, ...explainCollection(args.bundle, args.action, relevant) })
  if (args.write ?? args.action !== "read") return freeze({ ...base, ...explainWrite(args.bundle, args.action, args.record, relevant, args.existing, args.changedFields) })
  return freeze({ ...base, ...explainRead(args.bundle, args.action, args.record, relevant) })
}

function relevantPolicies(bundle: AbacPolicyBundle, action: string): NormalizedAbacPolicy[] {
  return bundle.policies
    .filter(policy => policy.moduleKey === bundle.moduleKey && policy.payload.actions.includes(action))
    .sort((left, right) => right.priority - left.priority)
}

function explainCollection(bundle: AbacPolicyBundle, action: string, relevant: NormalizedAbacPolicy[]) {
  const decision = evaluateAbacActionForCollection({ bundle, action })
  const policies = relevant.map(policy => {
    const simplified = simplifyPredicate(policy.compiledConditions)
    const outcome: AbacPolicyOutcome = isAlwaysFalse(simplified) ? "never" : isAlwaysTrue(simplified) ? "unconditional" : "conditional"
    return describe(policy, outcome, false)
  })
  return {
    allowed: decision.allowed,
    ...(decision.allowed ? {} : { refusal: decision.reasonCode }),
    decisions: [{ subject: "collection" as const, allowed: decision.allowed, reasonCode: decision.reasonCode, policies }],
    scope: decision.scope,
  }
}

function explainRead(bundle: AbacPolicyBundle, action: string, record: Record<string, unknown>, relevant: NormalizedAbacPolicy[]) {
  const decision = evaluateAbacRecordAction({ bundle, action, record })
  const explained = explainTiers("record", relevant, policy => evaluatePredicateTruth(record, policy.compiledConditions), bundle.defaultEffect)
  return {
    allowed: decision.allowed,
    ...(decision.allowed ? {} : { refusal: decision.reasonCode }),
    decisions: [explained],
    ...(action === "read" ? { fieldRead: Object.freeze(resolveFieldReadOverrides({ policies: bundle.policies, moduleKey: bundle.moduleKey, record })) } : {}),
  }
}

function explainWrite(
  bundle: AbacPolicyBundle,
  action: string,
  record: Record<string, unknown>,
  relevant: NormalizedAbacPolicy[],
  existing: Record<string, unknown> | undefined,
  changedFields: readonly string[] | undefined,
) {
  const changed = changedFields === undefined ? undefined : [...changedFields]
  const refusal = refusalOf(() => enforceAbacWrite({ bundle, action, record, ...(existing !== undefined ? { existing } : {}), ...(changed !== undefined ? { changedFields: changed } : {}) }))
  const images: Array<["pre-image" | "post-image" | "record", Record<string, unknown>]> = existing !== undefined ? [["pre-image", existing], ["post-image", record]] : [["record", record]]
  const decisions = images.map(([subject, image]) => explainTiers(subject, relevant, policy => evaluateWriteConditionTruth(image, policy.compiledConditions, action), "deny"))
  const refusedFields = action === "delete" ? [] : fieldWriteRefusals(bundle, action, record, existing, changed)
  return {
    allowed: refusal === undefined,
    ...(refusal !== undefined ? { refusal } : {}),
    decisions,
    refusedFields: Object.freeze(refusedFields),
  }
}

function explainTiers(
  subject: AbacDecisionExplanation["subject"],
  relevant: NormalizedAbacPolicy[],
  truthOf: (policy: NormalizedAbacPolicy) => boolean | null,
  defaultEffect: "allow" | "deny",
): AbacDecisionExplanation {
  // UNKNOWN (null) must stay distinct from FALSE: an unknown policy still claims its tier.
  const truths = new Map<NormalizedAbacPolicy, boolean | null>(relevant.map(policy => [policy, truthOf(policy)]))
  const truthFor = (policy: NormalizedAbacPolicy): boolean | null => truths.get(policy) as boolean | null
  const result = resolveTieredDecision({
    policies: relevant,
    getPriority: policy => policy.priority,
    getEffect: policy => policy.effect,
    matches: truthFor,
    defaultEffect,
  })
  const deciding = new Set(result.decidingPolicies)
  const policies = relevant.map(policy => {
    const truth = truthFor(policy)
    const outcome: AbacPolicyOutcome = result.priority !== undefined && policy.priority < result.priority
      ? "shadowed"
      : truth === true ? "matched" : truth === null ? "unknown" : "not-matched"
    return describe(policy, outcome, deciding.has(policy))
  })
  return Object.freeze({
    subject,
    allowed: result.allowed,
    reasonCode: result.reason,
    ...(result.priority !== undefined ? { priority: result.priority } : {}),
    policies: Object.freeze(policies),
  })
}

function describe(policy: NormalizedAbacPolicy, outcome: AbacPolicyOutcome, deciding: boolean): AbacPolicyExplanation {
  return Object.freeze({
    policyId: policy.source.policyId,
    effect: policy.effect,
    priority: policy.priority,
    scopeType: policy.source.scopeType,
    ...(policy.source.scopeRefId !== undefined ? { scopeRefId: policy.source.scopeRefId } : {}),
    outcome,
    deciding,
    conditions: policy.compiledConditions,
  })
}

/** Runs an enforcement check and returns the reason it refused, or undefined when it allowed. */
function refusalOf(check: () => void): string | undefined {
  try {
    check()
    return undefined
  } catch (error) {
    if (!(error instanceof FrameworkCoreError) || !WRITE_REFUSAL_CODES.has(error.code)) throw error
    const details = error.details as { reasonCode?: unknown } | undefined
    return typeof details?.reasonCode === "string" ? details.reasonCode : error.code
  }
}

function fieldWriteRefusals(
  bundle: AbacPolicyBundle,
  action: string,
  record: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
  changedFields: string[] | undefined,
): string[] {
  try {
    assertPolicyWritableFields({ policies: bundle.policies, moduleKey: bundle.moduleKey, action, record, ...(existing !== undefined ? { existing } : {}), ...(changedFields !== undefined ? { changedFields } : {}) })
    return []
  } catch (error) {
    if (!(error instanceof FrameworkCoreError) || error.code !== "FORBIDDEN") throw error
    const fields = (error.details as { fields?: unknown } | undefined)?.fields
    return Array.isArray(fields) ? fields.filter((field): field is string => typeof field === "string") : []
  }
}

function freeze<T extends object>(explanation: T): T {
  const decisions = (explanation as { decisions?: readonly object[] }).decisions
  if (decisions !== undefined) Object.freeze(decisions)
  return Object.freeze(explanation)
}

/** Renders an explanation as indented text, for test failure messages and logs read by operators. */
export function formatAbacExplanation(explanation: AbacExplanation): string {
  const lines = [`${explanation.allowed ? "allowed" : "refused"}: ${explanation.action} on ${explanation.moduleKey}${explanation.refusal !== undefined ? ` (${explanation.refusal})` : ""}`]
  for (const decision of explanation.decisions) {
    const tier = decision.priority !== undefined ? `, tier ${decision.priority}` : ""
    lines.push(`  ${decision.subject}: ${decision.allowed ? "allow" : "deny"} (${decision.reasonCode}${tier})`)
    if (decision.policies.length === 0) lines.push("    no relevant policy")
    for (const policy of decision.policies) {
      lines.push(`    [${policy.priority}] ${policy.effect} ${policy.policyId} (${policy.scopeType}): ${policy.outcome}${policy.deciding ? ", deciding" : ""}`)
    }
  }
  if (explanation.refusedFields !== undefined && explanation.refusedFields.length > 0) lines.push(`  refused fields: ${explanation.refusedFields.join(", ")}`)
  if (explanation.fieldRead !== undefined) {
    const entries = Object.entries(explanation.fieldRead)
    if (entries.length > 0) lines.push(`  field read: ${entries.map(([field, mode]) => `${field}=${mode}`).join(", ")}`)
  }
  if (explanation.scope !== undefined) lines.push(`  scope: ${JSON.stringify(explanation.scope)}`)
  if (explanation.inactivePolicyIds.length > 0) lines.push(`  inactive policies: ${explanation.inactivePolicyIds.join(", ")}`)
  return lines.join("\n")
}
