import { selectFieldReadPolicies } from "./fieldAccess"
import type { NormalizedAbacPolicy } from "./abacTypes"

/**
 * The columns a list read must fetch so the response is the one a full-row read would produce, for a caller who asked for
 * only some `fields` (docs/spec/query.md, "Projection pushdown under ABAC").
 *
 * Field visibility under ABAC is decided per row by `resolveFieldReadOverrides`, which evaluates the `compiledConditions` of
 * this module's read policies that carry `fieldAccess.read` against the durable row. Policy conditions are a closed
 * predicate language (`and` / `or` / `not` / `condition(field)` / `literal`), so the columns they read are exactly the
 * `field` names in that tree: the read set is computed, never guessed.
 *
 * Fail closed: the answer is `full` (read every column, as without pushdown) whenever the set cannot be proved sufficient:
 * a name that is not a declared column, a condition tree that is not a well-formed predicate or is too large to walk, or
 * nothing requested. A narrowed read is returned only when every input of the visibility decision is in it.
 *
 * Why a narrowed row cannot change a requested field's visibility (the `Object.keys(record)` allowlist loop included):
 * 1. Which policies match depends only on `evaluatePredicateTruth(record, compiledConditions)`; every field those
 *    conditions name is in the read set, and a present field has the same value as in the full row.
 * 2. For a field F that is in the narrowed row, the override of F is a function of the matching policies and of F alone:
 *    the allowlist loop sets `overrides[F]` when F is a key of the record (F is, in both rows), and the policy loop treats
 *    a field absent from the record exactly as one present and outside the allowlist (`implicitlyOmitted`). Overrides of
 *    other fields never feed into F's.
 * 3. `projectResponseRecord` writes F from `overrides[F]`, else the reserved default, else allow, and only for own keys of
 *    the record; the response then keeps only the requested fields, all of which are in the read set.
 * So every requested field is output, masked or omitted exactly as with the full row; fields left out of the narrowed row
 * are never in the response.
 */
export type AbacReadSetResult =
  | { readonly kind: "pushdown"; readonly fields: readonly string[] }
  | { readonly kind: "full"; readonly reason: AbacReadSetFullReason }

export type AbacReadSetFullReason =
  /** Nothing was requested, so there is nothing to narrow to. */
  | "no-projection"
  /** A requested or required name is not a declared column of the entity. */
  | "unknown-column"
  /** A policy condition is not a well-formed predicate, or is too large to walk. */
  | "unresolved-condition"

/** Predicate nodes walked per policy before the read set gives up (a guard, never reached by a sane policy). */
export const MAX_READ_SET_PREDICATE_NODES = 10_000

/**
 * Adds every field named by `predicate` to `into`. Returns false, with `into` unreliable, when the tree is not a
 * well-formed predicate (unknown node kind, a non-array group, a non-string field) or exceeds the node cap.
 * Iterative: a deep tree cannot overflow the stack.
 */
export function collectPredicateFields(predicate: unknown, into: Set<string>): boolean {
  const pending: unknown[] = [predicate]
  let visited = 0
  while (pending.length > 0) {
    const node = pending.pop()
    if (typeof node !== "object" || node === null) return false
    visited += 1
    if (visited > MAX_READ_SET_PREDICATE_NODES) return false
    const candidate = node as { kind?: unknown; field?: unknown; filters?: unknown; filter?: unknown }
    switch (candidate.kind) {
      case "condition":
        if (typeof candidate.field !== "string" || candidate.field.length === 0) return false
        into.add(candidate.field)
        break
      case "and":
      case "or":
        if (!Array.isArray(candidate.filters)) return false
        for (const child of candidate.filters as unknown[]) pending.push(child)
        break
      case "not":
        pending.push(candidate.filter)
        break
      case "literal":
        break
      default:
        return false
    }
  }
  return true
}

export interface AbacReadSetArgs {
  readonly policies: readonly NormalizedAbacPolicy[]
  readonly moduleKey: string
  /** The entity's declared fields: the only names that resolve to a column. */
  readonly columns: Readonly<Record<string, unknown>>
  /** The fields the caller asked for. */
  readonly requested: readonly string[]
  /** Columns the read needs besides the request: primary key, version, cursor sort fields, include keys, hook reads. */
  readonly required: readonly string[]
}

/** The read set of a list request under ABAC; see {@link AbacReadSetResult}. Pure. */
export function resolveAbacReadSet(args: AbacReadSetArgs): AbacReadSetResult {
  try {
    if (args.requested.length === 0) return { kind: "full", reason: "no-projection" }
    if (!Array.isArray(args.policies)) return { kind: "full", reason: "unresolved-condition" }
    const names = new Set<string>([...args.requested, ...args.required])
    for (const policy of selectFieldReadPolicies(args.policies, args.moduleKey)) {
      if (!collectPredicateFields(policy.compiledConditions, names)) return { kind: "full", reason: "unresolved-condition" }
    }
    for (const name of names) {
      if (typeof name !== "string" || !Object.hasOwn(args.columns, name)) return { kind: "full", reason: "unknown-column" }
    }
    return { kind: "pushdown", fields: [...names].sort() }
  } catch {
    // A malformed policy (a throwing getter, a hostile shape) is not provably sufficient: read everything.
    return { kind: "full", reason: "unresolved-condition" }
  }
}
