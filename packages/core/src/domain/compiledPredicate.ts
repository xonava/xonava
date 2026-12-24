/**
 * Normalised predicates of verified bundles (and of compiled rule sets) turned into closures, so a row is not
 * re-interpreted node by node. The interpreter (evaluatePredicate.ts) stays the reference: every operator is defined
 * there, a closure only answers the common same-type cases itself and hands every other value back to it, and any tree the
 * compiler does not fully understand is not compiled at all. No code is ever built from strings (no eval, no Function),
 * so this runs under a strict CSP and on edge runtimes.
 *
 * What may be compiled is decided by identity, never by content: only the policy objects and scopes registered here by the
 * code that froze them. A spread copy, a JSON round trip or a hand-built bundle holds other objects and is interpreted.
 * The closures live in WeakMaps keyed on those objects, so they go with their bundle, are never shared between bundles and
 * are bounded by the bundle's own size (at most 10,000 definition nodes).
 */
import type { PredicateCondition, PredicateNode, PredicateOp } from "./predicate"
import { compiledScopes } from "./compiledScopes"
import { compareCodePoints, evaluateOperator, evaluatePredicateTruth, MAX_PREDICATE_EVALUATION_DEPTH, parseRfc3339Timestamp } from "./evaluatePredicate"

type Truth = boolean | null
export type CompiledPredicate = (record: Readonly<Record<string, unknown>>) => Truth

/** Evaluations before a predicate is compiled: a bundle built for one request and one row is never compiled. */
export const COMPILE_AFTER_EVALUATIONS = 8

const OPERATORS: ReadonlySet<string> = new Set<PredicateOp>([
  "eq", "neq", "contains", "startsWith", "endsWith", "isEmpty", "isNotEmpty", "gt", "lt", "gte", "lte",
  "isTrue", "isFalse", "isNull", "isNotNull", "in", "includesAny", "includesAll", "between", "memberIncludes",
])

/** Comparison operators as the set of compare results (-1, 0, 1) that make them TRUE. */
const ACCEPTS: Partial<Record<PredicateOp, readonly [boolean, boolean, boolean]>> = {
  eq: [false, true, false],
  neq: [true, false, true],
  gt: [false, false, true],
  lt: [true, false, false],
  gte: [false, true, true],
  lte: [true, true, false],
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined
}

function compileCondition(condition: PredicateCondition): CompiledPredicate | null {
  const { field, op } = condition
  if (typeof field !== "string" || !OPERATORS.has(op)) return null
  const expected = condition.value
  const read = (record: Readonly<Record<string, unknown>>): unknown => Object.hasOwn(record, field) ? record[field] : undefined

  if (op === "isNull" || (op === "eq" && expected === null)) return (record) => isNullish(read(record))
  if (op === "isNotNull" || (op === "neq" && expected === null)) return (record) => !isNullish(read(record))

  const accepts = ACCEPTS[op]
  if (accepts !== undefined && typeof expected === "string") {
    // A string compares with a string by code point and with a Date as an RFC 3339 instant, parsed once here.
    const instant = parseRfc3339Timestamp(expected)
    const equality = op === "eq" || op === "neq"
    const whenEqual = accepts[1]
    return (record) => {
      const actual = read(record)
      if (typeof actual === "string") return equality ? (actual === expected) === whenEqual : accepts[compareCodePoints(actual, expected) + 1]!
      if (isNullish(actual)) return null
      if (actual instanceof Date) {
        const time = actual.getTime()
        return instant === null || Number.isNaN(time) ? null : accepts[Math.sign(time - instant) + 1]!
      }
      return evaluateOperator(actual, condition)
    }
  }
  if (accepts !== undefined && typeof expected === "number" && !Number.isNaN(expected)) {
    const [below, equal, above] = accepts
    return (record) => {
      const actual = read(record)
      if (typeof actual === "number") return Number.isNaN(actual) ? null : actual < expected ? below : actual > expected ? above : equal
      if (isNullish(actual)) return null
      return evaluateOperator(actual, condition)
    }
  }
  return (record) => evaluateOperator(read(record), condition)
}

function compileNode(node: PredicateNode, depth: number): CompiledPredicate | null {
  // The interpreter refuses a tree nested too deeply; such a tree is left to it.
  if (depth > MAX_PREDICATE_EVALUATION_DEPTH || typeof node !== "object" || node === null) return null
  switch (node.kind) {
    case "literal": {
      const value = node.value === true
      return () => value
    }
    case "condition":
      return compileCondition(node)
    case "not": {
      const inner = compileNode(node.filter, depth + 1)
      if (inner === null) return null
      return (record) => {
        const truth = inner(record)
        return truth === null ? null : !truth
      }
    }
    case "and":
    case "or": {
      if (!Array.isArray(node.filters)) return null
      const parts: CompiledPredicate[] = []
      for (const child of node.filters) {
        const part = compileNode(child, depth + 1)
        if (part === null) return null
        parts.push(part)
      }
      // Kleene: the decisive value (FALSE for and, TRUE for or) ends the walk; otherwise any UNKNOWN wins.
      const decisive = node.kind === "or"
      return (record) => {
        let truth: Truth = !decisive
        for (let index = 0; index < parts.length; index++) {
          const next = parts[index]!(record)
          if (next === decisive) return decisive
          if (next === null) truth = null
        }
        return truth
      }
    }
    default:
      return null
  }
}

/** Height (0 for a leaf) of a tree the compiler accepted. */
function height(node: PredicateNode): number {
  if (node.kind === "not") return 1 + height(node.filter)
  if (node.kind !== "and" && node.kind !== "or") return 0
  let tallest = -1
  for (const child of node.filters) tallest = Math.max(tallest, height(child))
  return tallest + 1
}

/** A closure equal to `evaluatePredicateTruth(record, predicate)`, or null when the interpreter must be used. */
export function compilePredicate(predicate: PredicateNode): CompiledPredicate | null {
  try {
    return compileNode(predicate, 0)
  } catch {
    return null
  }
}

interface Program {
  evaluations: number
  run?: CompiledPredicate | null
}

const programs = new WeakMap<object, Program>()

/**
 * Registers predicate holders that are frozen and verified, so their predicate may be compiled. Callers: the verified
 * bundle factory (policies) and the rule set compiler (rules).
 */
export function registerCompilable(holders: readonly object[]): void {
  for (const holder of holders) programs.set(holder, { evaluations: 0 })
}

export function isCompilable(holder: object): boolean {
  return programs.has(holder)
}

function run(program: Program, predicate: PredicateNode): CompiledPredicate | null {
  if (program.run !== undefined) return program.run
  if (++program.evaluations < COMPILE_AFTER_EVALUATIONS) return null
  return (program.run = compilePredicate(predicate))
}

/**
 * `evaluatePredicateTruth` of a holder's predicate, through its closure once it has been used often enough. The holder
 * is a registered policy or rule; any other object is interpreted.
 */
export function predicateTruth(holder: object, record: Readonly<Record<string, unknown>>, predicate: PredicateNode): Truth {
  const program = programs.get(holder)
  const compiled = program === undefined ? null : run(program, predicate)
  return compiled === null ? evaluatePredicateTruth(record, predicate) : compiled(record)
}

/** Registers the simplified, frozen action scope of a verified bundle, which the row recheck evaluates for every row. */
export function registerCompiledScope(scope: PredicateNode): void {
  if (compiledScopes.has(scope)) return
  const program: Program = { evaluations: 0 }
  let tall: number | undefined
  compiledScopes.set(scope, (depth) => {
    const compiled = run(program, scope)
    if (compiled === null) return undefined
    return depth + (tall ??= height(scope)) > MAX_PREDICATE_EVALUATION_DEPTH ? undefined : compiled
  })
}
