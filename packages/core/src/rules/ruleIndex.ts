import type { PredicateNode } from "../domain/predicate"
import type { RuleDefinition } from "./types"

interface RuleFacts {
  readonly fromMs: number | undefined
  readonly untilMs: number | undefined
  /** Top-level `field = literal` conjuncts: a rule whose predicate is an AND of conditions cannot match unless every one holds. */
  readonly equalities: readonly (readonly [string, string | number | boolean])[]
}

/** Per compiled (frozen) rule: its window parsed once and the equalities it requires. */
const ruleFacts = new WeakMap<object, RuleFacts>()

function requiredEqualities(node: PredicateNode, into: [string, string | number | boolean][]): void {
  if (node.kind === "condition") {
    if (node.op === "eq" && (typeof node.value === "string" || typeof node.value === "boolean" || (typeof node.value === "number" && !Number.isNaN(node.value)))) into.push([node.field, node.value])
  } else if (node.kind === "and") for (const child of node.filters) requiredEqualities(child, into)
}

export function factsOf(rule: RuleDefinition): RuleFacts {
  let facts = ruleFacts.get(rule)
  if (!facts) {
    const equalities: [string, string | number | boolean][] = []
    requiredEqualities(rule.when, equalities)
    facts = { fromMs: rule.effectiveFrom === undefined ? undefined : Date.parse(rule.effectiveFrom), untilMs: rule.effectiveUntil === undefined ? undefined : Date.parse(rule.effectiveUntil), equalities }
    ruleFacts.set(rule, facts)
  }
  return facts
}

export function active(rule: RuleDefinition, now: number): boolean {
  const { fromMs, untilMs } = factsOf(rule)
  return (fromMs === undefined || fromMs <= now) && (untilMs === undefined || now < untilMs)
}

/**
 * False only when the rule provably cannot match: one of its required equalities meets a fact that is a primitive of the
 * same kind with another value, or of another kind, or absent. Dates and bigints compare across kinds, so they are never
 * pre-rejected; everything else goes through the predicate evaluator.
 */
export function mayMatch(rule: RuleDefinition, data: Readonly<Record<string, unknown>>): boolean {
  for (const [field, expected] of factsOf(rule).equalities) {
    const actual = Object.hasOwn(data, field) ? data[field] : undefined
    if (actual instanceof Date || typeof actual === "bigint") continue
    if (actual === null || typeof actual === "object" || typeof actual === "function" || typeof actual === "symbol") return true
    if (typeof actual !== typeof expected || actual !== expected) return false
  }
  return true
}

/** One version of a rule key, with its position in the rule set. */
interface Version {
  readonly rule: RuleDefinition
  readonly position: number
}

interface SetIndex {
  readonly versions: ReadonlyMap<string, readonly Version[]>
  /** Rules that require no equality, so every fact set has to evaluate them. */
  readonly unindexed: readonly RuleDefinition[]
  /** Every other rule under one of its required equalities: field, then value. */
  readonly fields: ReadonlyArray<readonly [string, { readonly all: readonly RuleDefinition[]; readonly byValue: ReadonlyMap<unknown, readonly RuleDefinition[]> }]>
}

/** Per compiled (frozen) rule set; goes with it. */
const setIndexes = new WeakMap<object, SetIndex>()

function append<K, V>(into: Map<K, V[]>, key: K, value: V): void {
  const list = into.get(key)
  if (list) list.push(value)
  else into.set(key, [value])
}

function buildSetIndex(rules: readonly RuleDefinition[]): SetIndex {
  const versions = new Map<string, Version[]>()
  // The field with the most distinct required values splits the rules best.
  const values = new Map<string, Set<unknown>>()
  for (const rule of rules) {
    for (const [field, value] of factsOf(rule).equalities) {
      const seen = values.get(field)
      if (seen) seen.add(value)
      else values.set(field, new Set([value]))
    }
  }
  const unindexed: RuleDefinition[] = []
  const fields = new Map<string, { all: RuleDefinition[]; byValue: Map<unknown, RuleDefinition[]> }>()
  rules.forEach((rule, position) => {
    append(versions, rule.key, { rule, position })
    let chosen: readonly [string, unknown] | undefined
    for (const equality of factsOf(rule).equalities) {
      if (chosen === undefined || values.get(equality[0])!.size > values.get(chosen[0])!.size) chosen = equality
    }
    if (chosen === undefined) {
      unindexed.push(rule)
      return
    }
    let field = fields.get(chosen[0])
    if (!field) fields.set(chosen[0], field = { all: [], byValue: new Map() })
    field.all.push(rule)
    append(field.byValue, chosen[1], rule)
  })
  return { versions, unindexed, fields: [...fields] }
}

/** The position of the first active version of `rule`'s key, or undefined when `rule` is not the active one with the highest version. */
function currentOrder(versions: readonly Version[], rule: RuleDefinition, now: number): number | undefined {
  if (!active(rule, now)) return undefined
  let first: number | undefined
  for (const other of versions) {
    if (!active(other.rule, now)) continue
    if (other.rule.version > rule.version) return undefined
    first ??= other.position
  }
  return first
}

/**
 * The rules that are current at `now` and that `mayMatch` could accept for `data`, without visiting the others: the same
 * rules, in the same order, as filtering the whole set (inactive out, highest active version per key in the order keys
 * first appear). `data` is a data-only snapshot, so evaluating a rule reads nothing observable and cannot throw, and a
 * rule left out changes nothing.
 */
export function currentCandidates<TRule extends RuleDefinition>(set: { readonly rules: readonly TRule[] }, data: Readonly<Record<string, unknown>>, now: number): TRule[] {
  let index = setIndexes.get(set)
  if (!index) setIndexes.set(set, index = buildSetIndex(set.rules))
  const found: Array<readonly [number, RuleDefinition]> = []
  const offer = (rules: readonly RuleDefinition[]) => {
    for (const rule of rules) {
      const order = currentOrder(index.versions.get(rule.key)!, rule, now)
      if (order !== undefined) found.push([order, rule])
    }
  }
  offer(index.unindexed)
  for (const [name, field] of index.fields) {
    const actual = Object.hasOwn(data, name) ? data[name] : undefined
    // The same split as mayMatch: a primitive (or an absent field) selects its bucket, anything else may match any value.
    if (actual === undefined || typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean") offer(field.byValue.get(actual) ?? [])
    else offer(field.all)
  }
  return found.sort((left, right) => left[0] - right[0]).map(([, rule]) => rule as TRule)
}
