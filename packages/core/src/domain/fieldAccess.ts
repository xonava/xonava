import { predicateTruth } from "./compiledPredicate"
import { candidatePolicies, candidatePositions, markIndexable, policiesNaming } from "./policyIndex"
import { isVerifiedPolicyList } from "./abacBundleIntegrity"
import { evaluatePolicyWriteTruth } from "./abacWriteMatch"
import { ForbiddenError } from "./errors"
import type { NormalizedAbacPolicy } from "./abacTypes"
import type { FieldDescriptor, FieldFormat } from "../persistence/provider"

type FieldMetadataEntity = {
  fields: Record<string, FieldDescriptor>
}

export type FieldReadMode = "allow" | "omit" | "mask"
export type FieldReadOverride = FieldReadMode

/**
 * Reserved override key carrying the mode for declared fields the plan does not
 * name. Set to "omit" when an allow policy's read map acts as an allowlist, so a
 * field absent from the trusted record cannot default to "allow" at projection.
 */
export const FIELD_READ_DEFAULT_KEY = "*"

/** Restrictiveness ordering used to resolve equal-priority conflicts deterministically. */
const RESTRICTIVENESS: Record<FieldReadMode, number> = { allow: 0, mask: 1, omit: 2 }

/**
 * The policies whose conditions {@link resolveFieldReadOverrides} evaluates against a record: this module's read policies
 * that carry `fieldAccess.read`. It is the one definition of that set; `resolveAbacReadSet` names the columns those
 * conditions read from the same function, so the two cannot drift apart.
 */
export function selectFieldReadPolicies(policies: readonly NormalizedAbacPolicy[], moduleKey: string): NormalizedAbacPolicy[] {
  return policies
    .filter((policy) => policy.moduleKey === moduleKey && policy.payload.actions.includes("read"))
    .filter((policy) => policy.payload.fieldAccess?.read)
}

/**
 * The field-read policies of `moduleKey`, highest priority first, computed once per policy list. The list of a verified bundle
 * is deep-frozen and cannot change, so rows reuse it; any other list is selected again for every call, as before.
 * Sorting before the per-row filter equals filtering then sorting: the sort is stable and the filter keeps relative order.
 */
const fieldReadPolicyCache = new WeakMap<readonly NormalizedAbacPolicy[], Map<string, readonly NormalizedAbacPolicy[]>>()

function orderedFieldReadPolicies(policies: readonly NormalizedAbacPolicy[], moduleKey: string): readonly NormalizedAbacPolicy[] {
  const compute = () => selectFieldReadPolicies(policies, moduleKey).sort((left, right) => right.priority - left.priority)
  if (!isVerifiedPolicyList(policies)) return compute()
  let byModule = fieldReadPolicyCache.get(policies)
  if (!byModule) fieldReadPolicyCache.set(policies, byModule = new Map())
  let selected = byModule.get(moduleKey)
  if (!selected) {
    byModule.set(moduleKey, selected = Object.freeze(compute()))
    markIndexable(selected)
  }
  return selected
}

/**
 * Resolve conditional field-read overrides against a TRUSTED record. The
 * record passed here must be the durable authorized row, never hook-controlled
 * or enriched data, so a representation hook cannot rewrite the attributes that
 * decided visibility. Equal-priority conflicts resolve to the more restrictive
 * mode, and equal-priority allowlists intersect, so the outcome is independent
 * of policy ordering.
 */
export function resolveFieldReadOverrides(args: {
  policies: NormalizedAbacPolicy[]
  moduleKey: string
  record: Record<string, unknown>
}): Record<string, FieldReadOverride> {
  const ordered = orderedFieldReadPolicies(args.policies, args.moduleKey)
  // A deny whose condition is UNKNOWN (NULL attribute) still hides its
  // fields, matching the three-valued query scope; an UNKNOWN allow grants
  // nothing.
  const matches: NormalizedAbacPolicy[] = []
  let outcome = ""
  // The index leaves out only policies that are FALSE for this record, so they would not be among the matches.
  const candidates = candidatePositions(ordered, args.record)
  const count = candidates === undefined ? ordered.length : candidates.length
  for (let at = 0; at < count; at++) {
    const position = candidates === undefined ? at : candidates[at]!
    const policy = ordered[position]!
    const truth = predicateTruth(policy, args.record, policy.compiledConditions)
    if (truth !== true && (truth !== null || policy.effect === "allow")) continue
    matches.push(policy)
    outcome += `${position},`
  }
  const allowlistPriority = matches.find((policy) => policy.effect === "allow")?.priority
  // The result depends on which policies apply and, when an allowlist applies, on which fields the record has: rows that agree on both
  // share it. Only a verified (deep-frozen) policy list is memoized; any other list resolves every row from scratch, as before.
  const memo = isVerifiedPolicyList(args.policies) ? overridesMemo(args.policies, args.moduleKey) : undefined
  const memoKey = memo === undefined ? undefined : allowlistPriority === undefined ? outcome : `${outcome}|${JSON.stringify(Object.keys(args.record))}`
  const known = memo === undefined || memoKey === undefined ? undefined : memo.get(memoKey)
  if (known !== undefined) return { ...known }
  const resolved = resolveOverrides(matches, allowlistPriority, args.record)
  if (memo !== undefined && memoKey !== undefined && memo.size < MAX_MEMOIZED_OVERRIDES) memo.set(memoKey, Object.freeze({ ...resolved }))
  return resolved
}

const MAX_MEMOIZED_OVERRIDES = 256
const overridesMemoByPolicies = new WeakMap<readonly NormalizedAbacPolicy[], Map<string, Map<string, Readonly<Record<string, FieldReadOverride>>>>>()

function overridesMemo(policies: readonly NormalizedAbacPolicy[], moduleKey: string): Map<string, Readonly<Record<string, FieldReadOverride>>> {
  let byModule = overridesMemoByPolicies.get(policies)
  if (!byModule) overridesMemoByPolicies.set(policies, byModule = new Map())
  let memo = byModule.get(moduleKey)
  if (!memo) byModule.set(moduleKey, memo = new Map())
  return memo
}

function resolveOverrides(matches: readonly NormalizedAbacPolicy[], allowlistPriority: number | undefined, record: Record<string, unknown>): Record<string, FieldReadOverride> {
  const overrides: Record<string, FieldReadOverride> = {}
  const priorities = new Map<string, number>()
  // The highest-priority allow read maps act as allowlists. Several at that
  // priority intersect: a field stays visible only if every one lists it, so
  // the result never depends on policy order.
  const allowlists = matches
    .filter((policy) => policy.effect === "allow" && policy.priority === allowlistPriority)
    .map((policy) => policy.payload.fieldAccess?.read ?? {})
  const outsideAllowlist = (field: string) => allowlists.some((read) => !Object.hasOwn(read, field))

  if (allowlistPriority !== undefined) {
    overrides[FIELD_READ_DEFAULT_KEY] = "omit"
    for (const field of Object.keys(record)) {
      if (outsideAllowlist(field)) {
        overrides[field] = "omit"
        priorities.set(field, allowlistPriority)
      }
    }
  }

  for (const policy of matches) {
    for (const [field, mode] of Object.entries(policy.payload.fieldAccess?.read ?? {})) {
      // A field outside the allowlist is implicitly omitted at the allowlist's
      // priority even when it is not a key of the trusted record.
      const implicitlyOmitted = !priorities.has(field) && allowlistPriority !== undefined &&
        policy.priority <= allowlistPriority && outsideAllowlist(field)
      const previousPriority = implicitlyOmitted ? allowlistPriority : priorities.get(field)
      if (previousPriority !== undefined && previousPriority > policy.priority) continue
      const incoming: FieldReadMode = policy.effect === "deny" ? "omit" : mode
      if (previousPriority === policy.priority) {
        const existing = implicitlyOmitted ? "omit" : overrides[field]
        if (existing !== undefined && RESTRICTIVENESS[existing] >= RESTRICTIVENESS[incoming]) continue
        overrides[field] = incoming
        continue
      }
      overrides[field] = incoming
      priorities.set(field, policy.priority)
    }
  }

  return overrides
}

function maskValue(value: unknown, format: FieldFormat | undefined): unknown {
  if (value === null || value === undefined) return value
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional fallback to string coercion
  const text = typeof value === "string" ? value : String(value)

  if (format === "email") {
    const separator = text.indexOf("@")
    if (separator <= 1) return "[REDACTED]"
    return `${text[0]}***${text.slice(separator)}`
  }

  if (format === "phone" || format === "identifier") {
    return text.length <= 4 ? "[REDACTED]" : `***${text.slice(-4)}`
  }

  if (format === "date") {
    const match = text.match(/^(\d{4})/)
    return match?.[1] ?? "[REDACTED]"
  }

  return "[REDACTED]"
}

export function projectResponseRecord<TRow extends Record<string, unknown>>(args: {
  entity: FieldMetadataEntity
  record: TRow
  overrides?: Record<string, FieldReadOverride>
}): TRow {
  // Only declared entity fields are eligible for response output.
  const redacted: Record<string, unknown> = {}

  for (const [field, descriptor] of Object.entries(args.entity.fields)) {
    // Own properties only: `in` would also find Object.prototype members (a field named "constructor" or "toString").
    if (!Object.hasOwn(args.record, field)) continue
    const overrides = args.overrides
    const mode = overrides === undefined ? "allow"
      : Object.hasOwn(overrides, field) ? overrides[field]!
        : Object.hasOwn(overrides, FIELD_READ_DEFAULT_KEY) ? overrides[FIELD_READ_DEFAULT_KEY]!
          : "allow"

    if (mode === "omit") {
      delete redacted[field]
      continue
    }

    if (mode === "mask") {
      redacted[field] = maskValue(args.record[field], descriptor.format)
      continue
    }

    redacted[field] = args.record[field]
  }

  return redacted as TRow
}

/** A resolved, immutable field-visibility decision. */
export type FieldVisibilityPlan = Record<string, FieldReadOverride>

function isAlwaysTruePredicate(node: unknown): boolean {
  return typeof node === "object" && node !== null &&
    (node as { kind?: unknown }).kind === "and" &&
    Array.isArray((node as { filters?: unknown }).filters) &&
    (node as { filters: unknown[] }).filters.length === 0
}

/**
 * True when the field-write outcome for a permitted row can depend on the
 * row. Such decisions are only safe under optimistic concurrency because the
 * authorization-driving row state can otherwise change between the field
 * decision and the mutation (the atomic WHERE re-checks the action scope, so
 * only variation among PERMITTED rows matters).
 *
 * A permitted row's writable fields are the union of the write lists (no list
 * = every field) of the TRUE allows in its deciding tier; a deny that is not
 * FALSE there denies the whole row, so denies never vary the fields of a
 * permitted row. The outcome can therefore vary only when there are at least
 * two allows, at least one of them restricts fields, and at least one is
 * conditional (which allows are TRUE, or which tier decides, then depends on
 * the row). A conditional policy that itself restricts fields is always
 * flagged, as before, conservatively.
 */
export function hasRecordDependentFieldWrite(
  policies: NormalizedAbacPolicy[],
  moduleKey: string,
  action: string,
): boolean {
  const relevant = policies.filter((policy) => policy.moduleKey === moduleKey && policy.payload.actions.includes(action))
  const restricts = (policy: NormalizedAbacPolicy) =>
    Array.isArray(policy.payload.fieldAccess?.write) && policy.payload.fieldAccess.write.length > 0
  const conditional = (policy: NormalizedAbacPolicy) => !isAlwaysTruePredicate(policy.compiledConditions)
  if (relevant.some((policy) => restricts(policy) && conditional(policy))) return true
  const allows = relevant.filter((policy) => policy.effect === "allow")
  return allows.length >= 2 && allows.some(restricts) && allows.some(conditional)
}

function collectDeniedWriteFields(
  policies: NormalizedAbacPolicy[],
  moduleKey: string,
  action: string,
  record: Record<string, unknown>,
  fields: string[],
): string[] {
  // Three-valued: an UNKNOWN policy still claims its tier (as in the query
  // scope), an UNKNOWN deny applies, and an UNKNOWN allow grants nothing.
  // Creates ignore UNKNOWN from absent fields (evaluateWriteConditionTruth).
  const truths = new Map<NormalizedAbacPolicy, boolean | null>()
  for (const p of candidatePolicies(policiesNaming(policies, moduleKey, "actions", action), record)) {
    const truth = evaluatePolicyWriteTruth(record, p, action)
    if (truth !== false) truths.set(p, truth)
  }
  const relevant = Array.from(truths.keys())

  if (relevant.length === 0) return []

  // Only the highest matching priority tier is evaluated
  const priorities = Array.from(new Set(relevant.map((p) => p.priority))).sort((a, b) => b - a)
  const topPriority = priorities[0]
  const topTier = relevant.filter((p) => p.priority === topPriority)

  const denyPolicies = topTier.filter((p) => p.effect !== "allow")
  const allowPolicies = topTier.filter((p) => p.effect === "allow" && truths.get(p) === true)
  const tierHasAllow = topTier.some((p) => p.effect === "allow")

  const denyAll = denyPolicies.some((p) => !p.payload.fieldAccess?.write?.length)
  const allowAll = allowPolicies.some((p) => !p.payload.fieldAccess?.write?.length)

  const denied: string[] = []

  for (const field of fields) {
    // Deny + missing write list → all fields denied
    if (denyAll) {
      denied.push(field)
      continue
    }
    // Deny + write list → listed fields denied
    const fieldDenied = denyPolicies.some((p) => (p.payload.fieldAccess?.write ?? []).includes(field))
    if (fieldDenied) {
      denied.push(field)
      continue
    }

    // Allow + missing write list → all fields allowed
    if (allowAll) continue
    // Allow + write list → only listed fields allowed
    const fieldAllowed = allowPolicies.some((p) => (p.payload.fieldAccess?.write ?? []).includes(field))
    if (fieldAllowed) continue

    // Not mentioned by any allow policy with lists → implicitly denied
    if (tierHasAllow) {
      denied.push(field)
    }
  }

  return denied
}

/**
 * Assert the field-write tier permits every changed field. For updates pass
 * the durable pre-image as `existing`: the tier is resolved against both the
 * pre-image and the post-image `record`, and each changed field must be
 * permitted by both, so a patch cannot flip the attributes a restricting
 * policy's condition reads and fall through to a broader lower tier.
 */
export function assertPolicyWritableFields(args: {
  policies: NormalizedAbacPolicy[]
  moduleKey: string
  action: string
  record: Record<string, unknown>
  existing?: Record<string, unknown> | undefined
  changedFields?: string[] | undefined
}): void {
  const fields = args.changedFields ?? Object.keys(args.record)
  const images = args.existing !== undefined ? [args.existing, args.record] : [args.record]
  const denied: string[] = []
  for (const image of images) {
    for (const field of collectDeniedWriteFields(args.policies, args.moduleKey, args.action, image, fields)) {
      if (!denied.includes(field)) denied.push(field)
    }
  }

  if (denied.length > 0) {
    throw new ForbiddenError("You do not have permission to update one or more fields.", {
      fields: denied,
      reasonCode: "ABAC_FIELD_WRITE_DENIED",
    })
  }
}

export interface FieldQueryAccess {
  filter: string[]
  search: string[]
  sort: string[]
}

const FIELD_QUERY_MODES = ["filter", "search", "sort"] as const

function emptyFieldQueryAccess(): FieldQueryAccess {
  return { filter: [], search: [], sort: [] }
}

/**
 * Fields hidden by any module policy's read map. Conditions cannot be evaluated
 * here (there is no record yet), so the decision is conservative: any read
 * restriction declared on a field denies query access to it until an explicit
 * query grant re-allows the specific mode. A read allow policy's map is an
 * allowlist (see resolveFieldReadOverrides), so every known field it does not
 * list is denied too: whichever allowlist wins at read time, a field outside
 * any of them may be omitted from the response.
 */
function collectDeniedQueryFields(
  policies: NormalizedAbacPolicy[],
  moduleKey: string,
  onlyDenyEffect = false,
  knownFields: readonly string[] = [],
): string[] {
  const denied: string[] = []
  for (const policy of policies) {
    if (policy.moduleKey !== moduleKey) continue
    if (onlyDenyEffect && policy.effect === "allow") continue
    const read = policy.payload.fieldAccess?.read
    if (!read) continue
    for (const [field, mode] of Object.entries(read)) {
      // Deny-effect policies fold every read mode to omit, mirroring
      // resolveFieldReadOverrides. Allow-effect policies hide omit/mask fields.
      if (policy.effect !== "allow" || mode === "omit" || mode === "mask") {
        if (!denied.includes(field)) denied.push(field)
      }
    }
    // A deny read map naming the reserved default key sets the plan's default
    // to omit, hiding every field the map does not name: deny them all.
    if (policy.effect !== "allow" && Object.hasOwn(read, FIELD_READ_DEFAULT_KEY)) {
      for (const field of knownFields) if (!denied.includes(field)) denied.push(field)
    }
    if (policy.effect === "allow" && policy.payload.actions.includes("read")) {
      for (const field of knownFields) {
        if (!Object.hasOwn(read, field) && !denied.includes(field)) denied.push(field)
      }
    }
  }
  return denied
}

/**
 * Only unconditional allow-effect policies grant query access: a query is not
 * evaluated per row, so a grant from a policy whose condition may fail for
 * some row would expose values the record decision hides (the same rule as the
 * record-less capability decision). A grant can only re-open a field an allow
 * policy masks/omits: a deny's omission is never subtracted.
 */
function collectQueryGrants(policies: NormalizedAbacPolicy[], moduleKey: string, knownFields: readonly string[]): FieldQueryAccess {
  const grants = emptyFieldQueryAccess()
  const hardDenied = collectDeniedQueryFields(policies, moduleKey, true, knownFields)
  for (const policy of policies) {
    if (policy.moduleKey !== moduleKey || policy.effect !== "allow") continue
    if (!isAlwaysTruePredicate(policy.compiledConditions)) continue
    const query = policy.payload.fieldAccess?.query
    if (!query) continue
    for (const mode of FIELD_QUERY_MODES) {
      for (const field of query[mode] ?? []) {
        if (!hardDenied.includes(field) && !grants[mode].includes(field)) grants[mode].push(field)
      }
    }
  }
  return grants
}

/**
 * Resolve the fields a caller may use for filter/search/sort under ABAC.
 *
 * Rule: a field is query-allowable only when it is NOT masked/conditionally
 * hidden. A field declared `omit` or `mask` in `fieldAccess.read` is
 * query-DENIED unless explicitly granted in `fieldAccess.query`. A field with
 * no read restriction (or an explicit `allow` read mode) is query-allowed,
 * matching the current behavior for unrestricted fields.
 *
 * The result lists only the fields a policy explicitly grants or leaves
 * readable. It is not an allow-list of every queryable field: a field no
 * policy mentions is absent here and is governed by `resolveFieldQueryDenials`.
 */
export function resolveFieldQueryAccess(args: {
  policies: NormalizedAbacPolicy[]
  moduleKey: string
  /** Every field a caller could reference; see resolveFieldQueryDenials. */
  fields: readonly string[]
}): FieldQueryAccess {
  const deniedFields = collectDeniedQueryFields(args.policies, args.moduleKey, false, args.fields)
  const allowed = emptyFieldQueryAccess()
  const grants = collectQueryGrants(args.policies, args.moduleKey, args.fields)
  for (const mode of FIELD_QUERY_MODES) {
    for (const field of grants[mode]) {
      if (!allowed[mode].includes(field)) allowed[mode].push(field)
    }
  }
  // Explicitly readable fields carry no read restriction, so they stay
  // query-allowed across every mode unless another policy hides them.
  for (const policy of args.policies) {
    if (policy.moduleKey !== args.moduleKey) continue
    const read = policy.payload.fieldAccess?.read
    if (!read) continue
    for (const [field, mode] of Object.entries(read)) {
      if (mode === "allow" && policy.effect === "allow" && !deniedFields.includes(field)) {
        for (const queryMode of FIELD_QUERY_MODES) {
          if (!allowed[queryMode].includes(field)) allowed[queryMode].push(field)
        }
      }
    }
  }
  return allowed
}

/**
 * Effective DENY lists per query mode. Callers that own the candidate field
 * universe (entity-declared filterable/searchable/sortable columns) subtract
 * these from it; a masked field is denied unless an explicit query grant
 * re-allows the specific mode.
 */
export function resolveFieldQueryDenials(args: {
  policies: NormalizedAbacPolicy[]
  moduleKey: string
  /**
   * Every field a caller could reference (the bundle's `fieldCatalog` keys and
   * the entity's declared fields). Required so no caller can skip it: fields
   * outside a read allowlist are denied only when they appear here.
   */
  fields: readonly string[]
}): FieldQueryAccess {
  const deniedFields = collectDeniedQueryFields(args.policies, args.moduleKey, false, args.fields)
  const grants = collectQueryGrants(args.policies, args.moduleKey, args.fields)
  return {
    filter: deniedFields.filter((field) => !grants.filter.includes(field)),
    search: deniedFields.filter((field) => !grants.search.includes(field)),
    sort: deniedFields.filter((field) => !grants.sort.includes(field)),
  }
}

export function assertFieldQueryAccess(args: {
  denied: string[]
  fields: string[]
  mode: "filter" | "search" | "sort"
}): void {
  const offending = args.fields.filter((field) => args.denied.includes(field))
  if (offending.length === 0) return
  throw new ForbiddenError(
    `Querying field(s) ${offending.join(", ")} via ${args.mode} is not permitted by policy`,
    { fields: offending, reasonCode: "ABAC_FIELD_QUERY_DENIED" },
  )
}
