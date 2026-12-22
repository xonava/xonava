import { evaluatePredicateTruth } from "./evaluatePredicate"
import { predicateTruth } from "./compiledPredicate"
import type { PredicateNode } from "./predicate"

/**
 * Why a create-time evaluation is UNKNOWN. "absent": only because of fields the create body omits.
 * "present": at least one UNKNOWN comes from a field that is present (an explicit null, an incomparable value).
 */
type CreateTruth = true | false | "absent" | "present"

function combine(parts: readonly CreateTruth[], decisive: boolean): CreateTruth {
  // Kleene AND (decisive = false) / OR (decisive = true). A present-field UNKNOWN outranks an absent-field one:
  // the result is only "absent" when filling in the omitted fields alone could make it definite.
  if (parts.includes(decisive)) return decisive
  if (parts.includes("present")) return "present"
  if (parts.includes("absent")) return "absent"
  return !decisive
}

function createTruth(record: Record<string, unknown>, node: PredicateNode): CreateTruth {
  switch (node.kind) {
    case "and":
      return combine(node.filters.map((filter) => createTruth(record, filter)), false)
    case "or":
      return combine(node.filters.map((filter) => createTruth(record, filter)), true)
    case "not": {
      const inner = createTruth(record, node.filter)
      return typeof inner === "boolean" ? !inner : inner
    }
    case "condition": {
      const truth = evaluatePredicateTruth(record, node)
      if (truth !== null) return truth
      return Object.hasOwn(record, node.field) ? "present" : "absent"
    }
    default: {
      const truth = evaluatePredicateTruth(record, node)
      return truth === null ? "present" : truth
    }
  }
}

/**
 * Three-valued policy match for a write. Updates and deletes keep UNKNOWN
 * (the row already passed the three-valued action scope). A create has no
 * query scope and omitted fields take storage defaults, so UNKNOWN caused
 * only by fields ABSENT from the create body is not meaningful and counts as
 * no match. UNKNOWN that comes from a field that is present (an explicit
 * null) stays UNKNOWN and fails closed, whatever other fields are omitted.
 */
export function evaluateWriteConditionTruth(
  record: Record<string, unknown>,
  predicate: PredicateNode,
  action: string,
): boolean | null {
  const truth = evaluatePredicateTruth(record, predicate)
  if (truth !== null || action !== "create") return truth
  return createTruth(record, predicate) === "absent" ? false : null
}

/** {@link evaluateWriteConditionTruth} of a policy's condition, compiled when the policy is a verified bundle's. */
export function evaluatePolicyWriteTruth(
  record: Record<string, unknown>,
  policy: { readonly compiledConditions: PredicateNode },
  action: string,
): boolean | null {
  const truth = predicateTruth(policy, record, policy.compiledConditions)
  if (truth !== null || action !== "create") return truth
  return createTruth(record, policy.compiledConditions) === "absent" ? false : null
}
