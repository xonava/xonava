import type { PredicateNode } from "../domain"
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
