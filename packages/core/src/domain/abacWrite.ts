import { evaluateWriteConditionTruth } from "./abacWriteMatch"
import { ForbiddenError, ValidationError } from "./errors"
import { parseRfc3339Timestamp } from "./evaluatePredicate"
import { resolveTieredDecision } from "./abacTierDecision"
import { assertPolicyWritableFields } from "./fieldAccess"
import { toEvidence } from "./abacDecision"
import type { NormalizedAbacPolicy, AbacPolicyBundle } from "./abacTypes"
import { assertVerifiedAbacBundle } from "./abacBundleIntegrity"

export interface WriteAccessEvaluation {
  allowed: boolean
  reasonCode: string
  message: string
  policyMeta?: { moduleKey: string; effect: "allow" | "deny"; priority: number }
  evidence: Array<{
    policyId?: string
    effect: "allow" | "deny"
    priority: number
    scopeType?: string
    scopeRefId?: string | null
  }>
}

function policyAppliesToAction(policy: NormalizedAbacPolicy, action: string): boolean {
  return policy.payload.actions.includes(action)
}

/**
 * Three-valued match (`null` is UNKNOWN) so write decisions agree with the
 * query scope; see evaluateWriteConditionTruth for the create exception.
 */
function policyMatchesRecord(policy: NormalizedAbacPolicy, record: Record<string, unknown>, action: string): boolean | null {
  return evaluateWriteConditionTruth(record, policy.compiledConditions, action)
}

export function evaluateWriteAccessForRecordDetailed(args: {
  policies: NormalizedAbacPolicy[]
  moduleKey: string
  action: string
  record: Record<string, unknown>
}): WriteAccessEvaluation {
  const relevant = args.policies.filter(
    (policy) => policy.moduleKey === args.moduleKey && policyAppliesToAction(policy, args.action),
  )

  const result = resolveTieredDecision({
    policies: relevant,
    getPriority: (p) => p.priority,
    getEffect: (p) => p.effect,
    matches: (p) => policyMatchesRecord(p, args.record, args.action),
    defaultEffect: "deny",
  })

  const evidence = relevant.map(toEvidence)

  switch (result.reason) {
    case "ALLOW_POLICY_MATCHED":
      return {
        allowed: true,
        reasonCode: "ALLOW_POLICY_MATCHED",
        message: "An allow policy matched this record.",
        policyMeta: {
          moduleKey: args.moduleKey,
          effect: result.decidingPolicies[0]?.effect ?? "allow",
          priority: result.decidingPolicies[0]?.priority ?? 0,
        },
        evidence,
      }
    case "DENY_POLICY_MATCHED":
      return {
        allowed: false,
        reasonCode: "DENY_POLICY_MATCHED",
        message: "You do not have permission to update this record with the current values.",
        policyMeta: {
          moduleKey: args.moduleKey,
          effect: "deny",
          priority: result.decidingPolicies[0]?.priority ?? 0,
        },
        evidence,
      }
    case "NO_RELEVANT_POLICY":
      return {
        allowed: false,
        reasonCode: "NO_RELEVANT_POLICY",
        message: "No matching policy restrictions found for this action.",
        evidence,
      }
    default:
      return {
        allowed: false,
        reasonCode: "NO_POLICY_MATCHED_RECORD",
        message: "You do not have permission to update this record with the current values.",
        evidence,
      }
  }
}

const preImages = new WeakSet<object>()

/**
 * Brands a record as the durable PRE-image of an update, for callers that can
 * only pass one image per enforcement call (the HTTP AbacWriteEnforcer). The
 * record decision and field-write tier are enforced on it as usual; only the
 * written-value date-format check is skipped, because its values were not
 * written by this request. Framework-internal: brand only rows read from
 * storage, never request data. The brand is identity-based (a copy is unbranded).
 */
export function markAbacPreImage<T extends Record<string, unknown>>(record: T): T {
  preImages.add(record)
  return record
}

/**
 * A written string for a catalog `date` field must be exactly YYYY-MM-DD.
 * Policy literals for date fields are calendar dates and string values are
 * compared as strings, so another spelling of a forbidden date (an ISO
 * date-time such as "2024-01-01T00:00:00.000Z", padding, a short form) would
 * evaluate as a different value and slip past a date-equality deny, while the
 * database casts it to the forbidden date. Date instances are compared as
 * instants and stay accepted only for fields that set `strictDate: false`.
 * Every other catalog date field (unset, or `strictDate: true`) is strict:
 * only a real YYYY-MM-DD string is accepted. A `Date` (even at UTC midnight)
 * is rejected because the driver serializes it in the process's local time
 * zone, so storage could write a different calendar day than the one
 * authorization evaluated; so is any other type. `null` and `undefined` are
 * not checked. Only the written fields are checked: stored rows are expected
 * to hydrate date columns as YYYY-MM-DD strings or Dates.
 */
function validateWrittenDates(bundle: AbacPolicyBundle, record: Record<string, unknown>, fields: readonly string[]): void {
  const catalog = bundle.fieldCatalog
  for (const field of fields) {
    if (!Object.hasOwn(catalog, field) || catalog[field]?.type !== "date" || !Object.hasOwn(record, field)) continue
    const value = record[field]
    if (typeof value === "string") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || parseRfc3339Timestamp(value) === null) throw new ValidationError("date fields take YYYY-MM-DD", { field })
    } else if (catalog[field].strictDate !== false && value !== null && value !== undefined) {
      throw new ValidationError("strict date fields take a YYYY-MM-DD string", { field })
    }
  }
}

/**
 * Enforce a write against the post-image `record`. For updates, callers pass
 * the durable pre-image as `existing`: the field-write tier and the record
 * decision are then required to permit the write under BOTH images, so a patch
 * cannot escape a restricting policy by changing the attributes its condition
 * reads.
 */
export function enforceAbacWrite(args: {
  bundle: AbacPolicyBundle
  action: string
  record: Record<string, unknown>
  existing?: Record<string, unknown> | undefined
  changedFields?: string[] | undefined
}): void {
  assertVerifiedAbacBundle(args.bundle)
  // Only written values are format-checked: a stored pre-image (passed as
  // `existing`, or as a `record` branded with markAbacPreImage) is not, so a
  // row stored with a non-canonical date spelling can still be repaired.
  const record = args.record
  if (args.action !== "delete" && !preImages.has(record)) {
    validateWrittenDates(args.bundle, record, args.changedFields ?? Object.keys(record))
  }
  if (args.action !== "delete") {
    assertPolicyWritableFields({
      policies: args.bundle.policies,
      moduleKey: args.bundle.moduleKey,
      action: args.action,
      record,
      ...(args.existing !== undefined ? { existing: args.existing } : {}),
      ...(args.changedFields !== undefined ? { changedFields: args.changedFields } : {}),
    })
  }

  const images = args.existing !== undefined ? [args.existing, record] : [record]
  for (const image of images) {
    const evaluation = evaluateWriteAccessForRecordDetailed({
      policies: args.bundle.policies,
      moduleKey: args.bundle.moduleKey,
      action: args.action,
      record: image,
    })

    if (evaluation.allowed) continue

    throw new ForbiddenError(evaluation.message, {
      reasonCode: evaluation.reasonCode,
      moduleKey: args.bundle.moduleKey,
      action: args.action,
      policy: evaluation.policyMeta,
      evidence: evaluation.evidence,
    })
  }
}
